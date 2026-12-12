'use strict';

const { Plugin, PluginSettingTab, Setting, Notice, TFile, BasesView, Keymap, setIcon, Modal, FuzzySuggestModal, SuggestModal, prepareFuzzySearch, normalizePath, MarkdownRenderer, Component, Scope, FileView, WorkspaceLeaf, getAllTags, requestUrl, Platform } = require('obsidian');

const VIEW_TYPE = 'palmwiki-lite-cards';
const HOVER_SOURCE = 'palmwiki-home';
const HOVER_EDIT_SOURCE = 'palmwiki-home-edit'; // from the light card popup to Hover Editor
const INITIAL_CARDS = 40;
const MIN_INITIAL_CARDS = 12;
const INITIAL_CARDS_OPTIONS = Object.freeze([24, 40, 60, 80, 100]);
const CARD_STEP = 24;
const MAX_CARDS = 300;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);
const MAX_PREVIEW_BYTES = 512 * 1024;
// Icons offered for the Home button (Lucide names in Obsidian).
const HOME_ICONS = Object.freeze({
  'home': '家', 'book-open': '開いた本', 'library': '本棚', 'notebook': 'ノート', 'notebook-pen': 'ノートとペン',
  'tree-palm': 'ヤシの木', 'leaf': '葉', 'sprout': '芽', 'sparkles': 'きらめき', 'compass': '方位磁針', 'layout-grid': 'カード',
});
const DEFAULTS = Object.freeze({
  homePath: 'PalmWiki Home.base',
  switchCommand: '',
  showImages: true,
  initialCards: INITIAL_CARDS, // cards shown first on Home before scrolling / 続きを表示
  homeLabel: '', // the Home button's text; empty shows the Vault's name
  homeIcon: 'home', // the Home button's icon (a Lucide name from HOME_ICONS)
  searchExcludeFolders: ['99_System'],
  searchPreview: true, // the side preview on both search screens (wide screens only)
  bodySearchOrder: 'rank', // 'rank' (link rank, PageRank), 'modified' (newest first) or 'name'
  rankWeakDaily: true, // links from daily notes count for less in the link rank
  rankDownFolders: ['04_Archives', '90_象の墓場'], // notes here sort lower in the link-rank order
  cardPopover: true,
  popupTrigger: 'mod', // 'mod': Cmd/Ctrl + hover; 'hover': hover only (as in 2hop-links-plus)
  popupCardsPosition: 'above', // 'above' | 'below' | 'auto'
  cosensePaste: true, // pasting as in Cosense: quotes continue, YouTube embeds, Cmd+Shift+V titled links
});
const PREVIEW_CHARS = 20000;
const MAX_NOTE_SUGGESTIONS = 30;
const MAX_WORD_SUGGESTIONS = 5;
const MAX_FAVORITES = 100;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const SCAN_WORKERS = 4;
const SCAN_WORKERS_DESKTOP = 12;
const WARMUP_START_MS = 5000; // wait after layout ready so startup stays light
const WARMUP_STEP_MS = 32;
const WARMUP_NOTES_BATCH = 500;
const WARMUP_RANK_ROUNDS = 5;
const WARMUP_READ_DELAY_MS = 10000; // desktop-only cachedRead prewarm starts well after launch
const WARMUP_READ_BATCH = 16;
const WARMUP_READ_PAUSE_MS = 60;
const WARMUP_BUSY_PAUSE_MS = 500;

function normalizeInitialCards(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return INITIAL_CARDS;
  return Math.min(MAX_CARDS, Math.max(MIN_INITIAL_CARDS, Math.round(n)));
}

function scanWorkers() {
  return Platform?.isMobile ? SCAN_WORKERS : SCAN_WORKERS_DESKTOP;
}
// Attachments arriving by sync are handled together, at most twice a second.
const ATTACHMENT_BATCH_MS = 500;
// After the links change, the link rank is worked out again only when it is this old, or when the
// number of links changed.
const RANK_MAX_AGE = 5 * 60 * 1000;
// The body search starts reading once typing pauses this long.
const BODY_SEARCH_DELAY = 300;
// The Home list position is noted this long after scrolling stops.
const POSITION_SAVE_MS = 150;
// PARA-PKM marks Project and Area notes with these frontmatter tags.
const SCOPE_KINDS = Object.freeze({ Projects: 'プロジェクト', Areas: 'エリア' });
const DONE_STATUSES = new Set(['completed', 'done', 'archived', 'cancelled', 'canceled', '完了', '終了', '中止']);
const STATUS_LABELS = Object.freeze({ active: '進行中', completed: '完了', done: '完了', archived: 'アーカイブ' });

// Pasting as in Cosense (owner 2026-10-14). Cmd+V pastes text: inside a quote every pasted line
// stays in the quote, and a YouTube URL alone on a line becomes Obsidian's embed (it plays in place).
// Cmd+Shift+V turns a URL into a link titled with the page's name.
const QUOTE_PREFIX = /^([ \t]*(?:>[ \t]?)+)/;
const ONLY_MARKS = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]?)*$/;
const SINGLE_URL = /^https?:\/\/[^\s<>"]+$/i;
const TWEET_URL = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/\s]+\/status\/\d+/i;
const TITLE_TIMEOUT = 8000;

function quotePrefix(line) {
  const m = QUOTE_PREFIX.exec(line || '');
  return m ? m[1] : '';
}

// Edits that put the quote prefix on lines from+1..to (the lines a paste added), skipping lines
// that already carry it; an empty line gets the bare marker so the quote does not break.
function quoteEdits(lines, from, to, prefix) {
  const edits = [];
  if (!prefix) return edits;
  const bare = prefix.replace(/[ \t]+$/, '');
  for (let i = from + 1; i <= to; i++) {
    const text = lines[i - from - 1] ?? '';
    if (text.startsWith(bare)) continue;
    edits.push({ line: i, insert: text.trim() === '' ? bare : prefix });
  }
  return edits;
}

// The URL Obsidian's YouTube embed understands, or '' when the text is not one YouTube video URL.
function videoEmbedUrl(text) {
  const url = String(text || '').trim();
  if (!SINGLE_URL.test(url)) return '';
  let parsed;
  try { parsed = new URL(url); } catch { return ''; }
  const host = parsed.hostname.replace(/^(?:www\.|m\.|music\.)/, '');
  if (host === 'youtu.be') return /^\/[\w-]{6,}/.test(parsed.pathname) ? url : '';
  if (host !== 'youtube.com') return '';
  if (parsed.pathname === '/watch' && parsed.searchParams.get('v')) return url;
  // Shorts and live URLs: the embed reads the id from ?v=, so they are given in that form.
  const m = /^\/(?:shorts|live)\/([\w-]{6,})/.exec(parsed.pathname);
  return m ? `https://www.youtube.com/watch?v=${m[1]}` : '';
}

function isTweetUrl(text) { return TWEET_URL.test(String(text || '').trim()); }

// The cursor is where a line's own content would start: nothing but list or quote marks before it,
// nothing after it.
function emptyLineAt(before, after) { return ONLY_MARKS.test(before) && after.trim() === ''; }

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return named[code.toLowerCase()] ?? all;
  });
}

// A page's name from its HTML: og:title first (sites put the plain name there), else <title>.
function pageTitle(html) {
  const head = String(html || '').slice(0, 200000);
  const meta = /<meta\s[^>]*(?:property|name)\s*=\s*["']og:title["'][^>]*>/i.exec(head)?.[0];
  const og = meta && /content\s*=\s*(["'])([\s\S]*?)\1/i.exec(meta)?.[2];
  const title = og || /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] || '';
  return decodeEntities(title).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function titledLink(title, url) {
  const text = title.replace(/([\[\]\\])/g, '\\$1');
  return `[${text}](${/[\s()<>]/.test(url) ? `<${url}>` : url})`;
}

// Charset from the Content-Type header, else from the page's own <meta>, else UTF-8.
function pageCharset(contentType, bytes) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 4096));
  return (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] || 'utf-8').toLowerCase();
}

async function fetchPageTitle(url, request = requestUrl) {
  const res = await Promise.race([
    request({ url, method: 'GET', throw: false, headers: { 'Accept': 'text/html' } }),
    new Promise(resolve => setTimeout(() => resolve(null), TITLE_TIMEOUT)),
  ]).catch(() => null);
  if (!res || res.status >= 400 || !res.arrayBuffer) return '';
  const type = res.headers?.['content-type'] || res.headers?.['Content-Type'] || '';
  if (type && !/html/i.test(type)) return '';
  const bytes = new Uint8Array(res.arrayBuffer);
  let text;
  try { text = new TextDecoder(pageCharset(type, bytes)).decode(bytes); } catch { text = new TextDecoder().decode(bytes); }
  return pageTitle(text);
}

function safeHomePath(value) {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  if (!path || path.startsWith('/') || /[\\\x00-\x1f:*?"<>|]/.test(path)) return null;
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) return null;
  return path.endsWith('.base') ? path : null;
}

// 2hop-links-plus copies this into src/cardPreview.ts; tell its session when it changes.
function excerpt(body) {
  // Bounded plain-text extraction, not Markdown rendering; no embeds or network requests.
  let text = body.slice(0, 16384).replace(/^\uFEFF/, '');
  if (/^---\r?\n/.test(text)) {
    const end = text.slice(4).search(/\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/);
    if (end < 0) return '';
    text = text.slice(4 + end).replace(/^\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/, '');
  }
  return text.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[\[[^\]]*\]\]/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ').replace(/^\s{0,3}(?:#{1,6}|>|[-*+] |\d+\. )\s*/gm, '')
    .replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 280);
}

// Keep file references only; never scan note bodies or build a second index.
// A filter ({ head, accept }) applies before the 300 cap; its head note goes first.
function cardWindow(data, limit, filter = null) {
  const files = [];
  let total = 0;
  let head = null;
  for (const group of data?.groupedData || []) {
    for (const entry of group.entries) {
      if (entry.file.extension !== 'md') continue;
      if (filter && !filter.accept(entry.file)) continue;
      total++;
      if (filter?.head && entry.file.path === filter.head) { head = entry.file; continue; }
      if (files.length < MAX_CARDS) files.push(entry.file);
    }
  }
  if (head) { files.unshift(head); if (files.length > MAX_CARDS) files.pop(); }
  return { files, total, shown: files.slice(0, Math.min(MAX_CARDS, Math.max(1, limit))) };
}

function markdownFiles(data) {
  const files = [];
  for (const group of data?.groupedData || []) {
    for (const entry of group.entries) if (entry.file.extension === 'md') files.push(entry.file);
  }
  return files;
}

// Terms for "mentioned without a link": the note name and its aliases, like Obsidian's unlinked mentions.
function mentionTerms(title, aliases) {
  return [...new Set([title, ...aliases].map(term => String(term).trim().toLowerCase()).filter(term => term.length >= 2))];
}

function queryTerms(query) {
  return String(query).toLowerCase().split(/\s+/).filter(Boolean);
}

// Obsidian keeps the daily notes folder in the core plugin's options (internal, feature-detected).
function dailyFolder(app) {
  const folder = app.internalPlugins?.plugins?.['daily-notes']?.instance?.options?.folder;
  return typeof folder === 'string' && folder.trim() ? folder.trim().replace(/\/+$/, '') + '/' : null;
}

// Search text is compared after NFKC (full/half width), lower case and katakana → hiragana.
function normalizeSearch(text) {
  return String(text).normalize('NFKC').toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

// A quick test on the raw note text, before normalizeSearch, that never drops a note the full test
// would keep. For a search character, every raw character that can turn into it is listed from the
// runtime's own Unicode tables, once per session (in small steps, so nothing waits on it):
// - fold: raw characters whose normalized form, or the normalized form of a part of their
//   decomposition, contains it (\uff76, \u30ab, \u30ac and \u32d5 for \u304b; A, \uff21 and \u00e1 for a);
// - parts: raw characters whose decomposition contains it (\uff9c and \u30f7 for \u30ef), for characters that
//   normalization puts together from a base and a mark that follows (\uff9c\uff9e \u2192 \u30f7).
// Until the lists are ready, every note gets the full test.
// Unicode ranges that cover every code point whose NFKD, lower-case or katakana form folds
// to another character, skipping large non-folding blocks (CJK ideographs, PUA, surrogates).
const FOLD_RANGES = [
  [0x0041, 0x24ff], [0x2a00, 0x33ff], [0xa640, 0xd7a3], [0xf900, 0xffff],
  [0x10400, 0x11fff], [0x16100, 0x16fff], [0x1b100, 0x1b1ff],
  [0x1cc00, 0x1efff], [0x1f100, 0x1f2ff], [0x1fb00, 0x1fbff], [0x2f800, 0x2fa1f],
];
const FOLD_STEP = 0x2000;
let foldTable = null;
let foldBuild = null;

function addFoldSources(table, from, to) {
  for (let cp = from; cp < to; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    const parts = ch.normalize('NFKD');
    if (parts === ch && ch.toLowerCase() === ch && !(cp >= 0x30a1 && cp <= 0x30f6)) continue;
    const outs = new Set(normalizeSearch(ch));
    for (const part of parts) for (const c of normalizeSearch(part)) outs.add(c);
    outs.delete(ch);
    for (const c of outs) { const list = table.fold.get(c); if (list) list.push(ch); else table.fold.set(c, [ch]); }
    if (parts !== ch) {
      for (const part of new Set(parts)) {
        if (part === ch) continue;
        const list = table.parts.get(part); if (list) list.push(ch); else table.parts.set(part, [ch]);
      }
    }
  }
}

function newFoldTable() { return { fold: new Map(), parts: new Map(), sources: new Map() }; }

// The lists at once (tests), or null while they are being made in the background.
function searchFoldTable({ now = false } = {}) {
  if (foldTable) return foldTable;
  if (now) {
    const table = newFoldTable();
    for (const [start, end] of FOLD_RANGES) addFoldSources(table, start, end + 1);
    foldTable = table; foldBuild = null;
    return foldTable;
  }
  if (!foldBuild) {
    const table = newFoldTable();
    let rangeIdx = 0;
    let cp = FOLD_RANGES[0][0];
    const step = () => {
      if (foldTable) return;
      let budget = FOLD_STEP;
      while (rangeIdx < FOLD_RANGES.length && budget > 0) {
        const rangeEnd = FOLD_RANGES[rangeIdx][1] + 1;
        const end = Math.min(cp + budget, rangeEnd);
        addFoldSources(table, cp, end);
        budget -= end - cp;
        cp = end;
        if (cp >= rangeEnd) {
          rangeIdx++;
          if (rangeIdx < FOLD_RANGES.length) cp = FOLD_RANGES[rangeIdx][0];
        }
      }
      if (rangeIdx >= FOLD_RANGES.length) { foldTable = table; foldBuild = null; } else foldBuild = setTimeout(step, 0);
    };
    foldBuild = setTimeout(step, 0);
  }
  return null;
}

// Every raw character that can become `ch` in normalized text.
function foldSources(table, ch) {
  const known = table.sources.get(ch);
  if (known) return known;
  const chars = new Set([ch, ...(table.fold.get(ch) || [])]);
  for (const x of [...chars]) {
    const base = x.normalize('NFD');
    if (base === x) continue;
    const starter = String.fromCodePoint(base.codePointAt(0));
    chars.add(starter);
    for (const raw of table.parts.get(starter) || []) chars.add(raw);
  }
  table.sources.set(ch, chars);
  return chars;
}

// For normalized search words, raw-text tests for their most selective characters, or null while
// the lists are not ready. Characters with a single raw source use plain string search (no RegExp).
// Final sigma (\u03c2, from \u03a3 at a word's end) depends on context, so it is never used.
function searchPretest(terms, table = searchFoldTable()) {
  if (!table) return null;
  const seen = new Set();
  const candidates = [];
  for (const term of terms) {
    for (const ch of term) {
      if (seen.has(ch) || ch === '\u03c2' || /^\p{M}$/u.test(ch)) continue;
      seen.add(ch);
      candidates.push(foldSources(table, ch));
    }
  }
  if (!candidates.length) return () => true;
  candidates.sort((a, b) => a.size - b.size);
  const limit = Math.min(candidates.length, 8);
  const literals = [];
  const regexes = [];
  for (let i = 0; i < limit; i++) {
    const chars = candidates[i];
    if (chars.size === 1) {
      literals.push(chars.values().next().value);
    } else {
      const cls = [...chars].map(c => /[\\\]\[^-]/.test(c) ? '\\' + c : c).join('');
      regexes.push(new RegExp(`[${cls}]`, 'u'));
    }
  }
  return text => {
    for (let i = 0; i < literals.length; i++) if (!text.includes(literals[i])) return false;
    for (let i = 0; i < regexes.length; i++) if (!regexes[i].test(text)) return false;
    return true;
  };
}

// Whether every note holding all the new words also holds all the earlier ones (each earlier word
// is inside one of the new words), so the new search can look only at the earlier hits.
function narrowsQuery(previous, terms) {
  return previous.length > 0 && terms.length > 0 && previous.every(old => terms.some(term => term.includes(old)));
}

// Where the search words are in a text, as ranges of the original text. Each character is normalized
// on its own (as normalizeSearch does for the whole), so a range maps back to the text as written:
// 「セイビ」 is found and marked for the word 「せいび」.
function matchRanges(text, words, normalizedTerms = null) {
  const terms = normalizedTerms || [...new Set(words.map(normalizeSearch).map(term => term.trim()).filter(Boolean))];
  if (!terms.length || !text) return [];
  const raw = String(text);
  const whole = normalizeSearch(raw);
  let anyMatch = false;
  for (let i = 0; i < terms.length; i++) {
    if (whole.includes(terms[i])) { anyMatch = true; break; }
  }
  if (!anyMatch) return [];
  let key = '';
  const map = [];
  let at = 0;
  const chars = [...raw];
  for (let c = 0; c < chars.length; c++) {
    // A voicing mark that follows (half-width ﾞﾟ or a combining one) is normalized with its kana: ﾋﾞ → び.
    let ch = chars[c];
    while (c + 1 < chars.length && /[\uff9e\uff9f\u3099\u309a]/.test(chars[c + 1])) ch += chars[++c];
    const norm = normalizeSearch(ch);
    for (let k = 0; k < norm.length; k++) map.push(at);
    key += norm;
    at += ch.length;
  }
  map.push(at);
  const ranges = [];
  for (const term of terms) {
    for (let i = key.indexOf(term); i >= 0 && ranges.length < 200; i = key.indexOf(term, i + term.length)) {
      ranges.push([map[i], map[i + term.length]]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

// Fills el with text, the search words wrapped in Obsidian's own highlight for suggestion lists.
function setHighlighted(el, text, words) {
  const ranges = matchRanges(text, words);
  if (!ranges.length) { el.textContent = text; return; }
  const doc = el.ownerDocument;
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start > pos) el.append(doc.createTextNode(text.slice(pos, start)));
    const span = doc.createElement('span');
    span.className = 'suggestion-highlight palmwiki-search-match';
    span.textContent = text.slice(start, end);
    el.append(span);
    pos = end;
  }
  if (pos < text.length) el.append(doc.createTextNode(text.slice(pos)));
}

function inFolders(path, folders) {
  return folders.some(folder => path === folder || path.startsWith(folder + '/'));
}

function makeSearchNote(app, file) {
  const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
  const aliases = [frontmatter?.aliases, frontmatter?.alias].flat().filter(alias => typeof alias === 'string' && alias.trim());
  return { file, title: file.basename, titleKey: normalizeSearch(file.basename), aliases, aliasKeys: aliases.map(normalizeSearch) };
}

// Names of the notes the unified search can offer; cached and updated incrementally.
function searchableNotes(app, excludeFolders) {
  const ignored = typeof app.metadataCache.isUserIgnored === 'function' ? p => app.metadataCache.isUserIgnored(p) : () => false;
  const notes = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (inFolders(file.path, excludeFolders) || ignored(file.path)) continue;
    notes.push(makeSearchNote(app, file));
  }
  return notes;
}

// The notes the body search reads: the same as searchableNotes, without the names.
function searchableFiles(app, excludeFolders) {
  const ignored = typeof app.metadataCache.isUserIgnored === 'function' ? p => app.metadataCache.isUserIgnored(p) : () => false;
  return app.vault.getMarkdownFiles().filter(file => !inFolders(file.path, excludeFolders) && !ignored(file.path));
}

// Like Another Quick Switcher's Recent search: every space-separated word must be in the
// title or an alias; prefix matches first, then title over alias, recently opened, modified.
// Only when nothing matches, fall back to Obsidian's fuzzy match (letters in order).
function noteHasTerm(note, term) {
  if (note.titleKey.includes(term)) return true;
  const aliases = note.aliasKeys;
  for (let i = 0; i < aliases.length; i++) if (aliases[i].includes(term)) return true;
  return false;
}

function noteStartsWith(note, term) {
  if (note.titleKey.startsWith(term)) return true;
  const aliases = note.aliasKeys;
  for (let i = 0; i < aliases.length; i++) if (aliases[i].startsWith(term)) return true;
  return false;
}

function matchNotes(notes, query, recentPaths = []) {
  const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const recent = new Map(recentPaths.map((path, index) => [path, index]));
  const fallbackRank = recentPaths.length;
  const firstTerm = terms[0];
  const scored = [];
  for (let n = 0; n < notes.length; n++) {
    const note = notes[n];
    let allMatch = true;
    let titleMatch = true;
    for (let t = 0; t < terms.length; t++) {
      const term = terms[t];
      if (!note.titleKey.includes(term)) {
        titleMatch = false;
        let foundInAlias = false;
        const aliases = note.aliasKeys;
        for (let a = 0; a < aliases.length; a++) {
          if (aliases[a].includes(term)) { foundInAlias = true; break; }
        }
        if (!foundInAlias) { allMatch = false; break; }
      }
    }
    if (!allMatch) continue;
    const r = recent.get(note.file.path);
    scored.push({
      note,
      order: [
        noteStartsWith(note, firstTerm) ? 0 : 1,
        titleMatch ? 0 : 1,
        r !== undefined ? r : fallbackRank,
        -note.file.stat.mtime,
      ],
    });
  }
  if (!scored.length && typeof prepareFuzzySearch === 'function') {
    const fuzzy = prepareFuzzySearch(terms.join(' '));
    for (let n = 0; n < notes.length; n++) {
      const note = notes[n];
      let best = fuzzy(note.titleKey)?.score ?? -Infinity;
      const aliases = note.aliasKeys;
      for (let a = 0; a < aliases.length; a++) {
        const s = fuzzy(aliases[a])?.score ?? -Infinity;
        if (s > best) best = s;
      }
      if (best > -Infinity) {
        const r = recent.get(note.file.path);
        scored.push({ note, order: [-best, r !== undefined ? r : fallbackRank, -note.file.stat.mtime] });
      }
    }
  }
  scored.sort((a, b) => {
    for (let i = 0; i < a.order.length; i++) if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
    return 0;
  });
  return scored.slice(0, MAX_NOTE_SUGGESTIONS).map(item => item.note);
}

function createLinkRanksStepper(resolvedLinks, unresolvedLinks = {}, { weakSources = () => false, iterations = 30, damping = 0.85 } = {}) {
  // Notes that only receive links count too, whether or not Obsidian lists them with no links out.
  const index = new Map();
  const paths = [];
  const addMd = path => {
    if (!path.endsWith('.md') || index.has(path)) return;
    index.set(path, paths.length);
    paths.push(path);
  };
  const resolved = resolvedLinks || {};
  const resolvedKeys = Object.keys(resolved);
  for (let i = 0; i < resolvedKeys.length; i++) {
    const from = resolvedKeys[i];
    addMd(from);
    const links = resolved[from];
    if (!links) continue;
    const targets = Object.keys(links);
    for (let j = 0; j < targets.length; j++) addMd(targets[j]);
  }
  const noteCount = paths.length;
  if (!noteCount) return { done: true, step() { return true; }, result() { return new Map(); } };

  const edgeFrom = [];
  const edgeTo = [];
  const unresolved = unresolvedLinks || {};
  const empty = new Map();

  for (let i = 0; i < noteCount; i++) {
    const path = paths[i];
    const links = resolved[path];
    if (links) {
      const targets = Object.keys(links);
      for (let j = 0; j < targets.length; j++) {
        const to = targets[j];
        if (to === path) continue;
        const idx = index.get(to);
        if (idx !== undefined) {
          edgeFrom.push(i);
          edgeTo.push(idx);
        }
      }
    }
    const unres = unresolved[path];
    if (unres) {
      const names = Object.keys(unres);
      for (let j = 0; j < names.length; j++) {
        const name = names[j];
        let node = empty.get(name);
        if (node === undefined) {
          node = noteCount + empty.size;
          empty.set(name, node);
        }
        edgeFrom.push(i, node);
        edgeTo.push(node, i);
      }
    }
  }

  const n = noteCount + empty.size;
  const deg = new Int32Array(n);
  const edgeCount = edgeFrom.length;
  for (let e = 0; e < edgeCount; e++) deg[edgeFrom[e]]++;

  const offsets = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + deg[i];
  const targets = new Int32Array(edgeCount);
  const cursor = offsets.slice(0, n);
  for (let e = 0; e < edgeCount; e++) targets[cursor[edgeFrom[e]]++] = edgeTo[e];

  const factor = new Float64Array(n);
  const poolFactor = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const d = deg[i];
    const passed = i < noteCount && weakSources(paths[i]) ? 0.25 : 1;
    if (d === 0) {
      poolFactor[i] = 1;
    } else {
      poolFactor[i] = 1 - passed;
      factor[i] = damping * passed / d;
    }
  }

  let rank = new Float64Array(n).fill(1 / n);
  let next = new Float64Array(n);
  const base = (1 - damping) / n;
  let round = 0;

  return {
    get done() { return round >= iterations; },
    step(maxRounds = iterations) {
      const endRound = Math.min(iterations, round + maxRounds);
      for (; round < endRound; round++) {
        next.fill(base);
        let pool = 0;
        for (let i = 0; i < n; i++) {
          const r = rank[i];
          const pf = poolFactor[i];
          if (pf) pool += r * pf;
          const start = offsets[i];
          const end = offsets[i + 1];
          if (start < end) {
            const share = r * factor[i];
            for (let e = start; e < end; e++) next[targets[e]] += share;
          }
        }
        const spread = damping * pool / n;
        for (let i = 0; i < n; i++) next[i] += spread;
        const swap = rank; rank = next; next = swap;
      }
      return round >= iterations;
    },
    result() {
      const ranks = new Map();
      for (let i = 0; i < noteCount; i++) ranks.set(paths[i], rank[i]);
      return ranks;
    },
  };
}

function linkRanks(resolvedLinks, unresolvedLinks = {}, opts = {}) {
  const stepper = createLinkRanksStepper(resolvedLinks, unresolvedLinks, opts);
  stepper.step();
  return stepper.result();
}

// How strongly a note links to the search words, from the links Obsidian already keeps (no text read):
// 2 when it links to a page named exactly a word ([[レシピ]], even an empty page), 1 when a link's
// page name starts or ends with a word ([[しそバターレシピ]]), else 0. A word in the middle of another
// (クリオプレシピテート, in the text or as [[クリオプレシピテート]]) stays at 0.
function linkTier(cache, terms) {
  let tier = 0;
  for (const link of [...(cache?.links || []), ...(cache?.frontmatterLinks || [])]) {
    const name = normalizeSearch(String(link?.link || '').split('#')[0].split('|')[0].split('/').pop().trim());
    if (!name) continue;
    if (terms.includes(name)) return 2;
    if (terms.some(term => name.startsWith(term) || name.endsWith(term))) tier = 1;
  }
  return tier;
}

// One line of the note around the first search word, for the result list.
function bodySnippet(text, key, terms) {
  let at = -1;
  for (const term of terms) { const i = key.indexOf(term); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return '';
  const start = Math.max(0, text.lastIndexOf('\n', at) + 1, at - 30);
  const endLine = text.indexOf('\n', at);
  const end = Math.min(endLine < 0 ? text.length : endLine, at + 60);
  return (start > 0 && text[start - 1] !== '\n' ? '…' : '') + text.slice(start, end).trim();
}

// Various Complements has no public API; its word index is read defensively and simply
// yields nothing if the plugin, its vault/dictionary words, or this internal shape is absent.
const complementBucketCache = new WeakMap();

function normalizedBucket(bucket) {
  let cached = complementBucketCache.get(bucket);
  if (cached && cached.len === bucket.length) return cached.entries;
  const entries = cached && cached.len < bucket.length ? cached.entries : [];
  const start = entries.length;
  for (let i = start; i < bucket.length; i++) {
    const value = typeof bucket[i]?.value === 'string' ? bucket[i].value : '';
    entries.push({ value, norm: value ? normalizeSearch(value) : '' });
  }
  cached = { len: bucket.length, entries };
  complementBucketCache.set(bucket, cached);
  return entries;
}

function complementWords(app, term) {
  try {
    const indexed = app.plugins?.plugins?.['various-complements']?.suggester?.indexedWords;
    const key = normalizeSearch(term);
    if (!indexed || !key) return [];
    const words = new Map();
    const firstChars = [...new Set([term[0], term[0].toLowerCase(), term[0].toUpperCase()])];
    for (const kind of ['customDictionary', 'currentVault', 'currentFile']) {
      const buckets = indexed[kind];
      if (!buckets || typeof buckets !== 'object') continue;
      for (let f = 0; f < firstChars.length; f++) {
        const bucket = buckets[firstChars[f]];
        if (!Array.isArray(bucket) || !bucket.length) continue;
        const entries = normalizedBucket(bucket);
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.norm.length > key.length && entry.norm.startsWith(key) && !words.has(entry.norm)) {
            words.set(entry.norm, entry.value);
            if (words.size >= MAX_WORD_SUGGESTIONS) return [...words.values()];
          }
        }
      }
    }
    return [...words.values()];
  } catch {
    return [];
  }
}

// Search previews need the side-by-side layout of wide screens (styles.css hides them at 760px and
// below). On a phone the pane is not built at all, so no note is read or rendered for it.
function wideEnoughForPreview(win) {
  return !!win?.matchMedia?.('(min-width: 761px)')?.matches;
}

function noteTitle(path) {
  return String(path).split('/').pop().replace(/\.md$/i, '');
}

function scopeKind(frontmatter) {
  const raw = [frontmatter?.tags, frontmatter?.tag].flat()
    .flatMap(tag => typeof tag === 'string' ? tag.split(/[,\s]+/) : []);
  const tags = raw.map(tag => tag.replace(/^#/, ''));
  return Object.keys(SCOPE_KINDS).find(kind => tags.includes(kind)) || null;
}

// Runs only when the picker opens, never while the home renders.
function listScopes(app) {
  const items = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
    const kind = scopeKind(frontmatter);
    if (!kind) continue;
    const aliases = [frontmatter.aliases, frontmatter.alias].flat().filter(alias => typeof alias === 'string' && alias.trim());
    const status = typeof frontmatter.status === 'string' ? frontmatter.status.trim() : '';
    items.push({ path: file.path, title: file.basename, kind, status, aliases });
  }
  return items;
}

// Members of a Project/Area: its note plus every note linked to or from it
// (body or frontmatter links, as resolved by Obsidian).
function buildBacklinks(resolvedLinks) {
  const map = new Map();
  const resolved = resolvedLinks || {};
  const sources = Object.keys(resolved);
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const targets = resolved[source];
    if (!targets) continue;
    const keys = Object.keys(targets);
    for (let j = 0; j < keys.length; j++) {
      const target = keys[j];
      let list = map.get(target);
      if (!list) { list = []; map.set(target, list); }
      list.push(source);
    }
  }
  return map;
}

function scopeMembers(app, scopePath, backlinks = null) {
  const links = app.metadataCache.resolvedLinks || {};
  const members = new Set([scopePath]);
  const direct = links[scopePath];
  if (direct) {
    const targets = Object.keys(direct);
    for (let i = 0; i < targets.length; i++) members.add(targets[i]);
  }
  if (backlinks) {
    const incoming = backlinks.get(scopePath);
    if (incoming) for (let i = 0; i < incoming.length; i++) members.add(incoming[i]);
    return members;
  }
  const sources = Object.keys(links);
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const targets = links[source];
    if (targets && Object.prototype.hasOwnProperty.call(targets, scopePath)) members.add(source);
  }
  return members;
}

// Notes with a tag named like a Project/Area (its note name or an alias): `#サブスク`, or a part of a
// nested tag such as `#PKM/サブスク` or `#サブスク/請求`. Compared after NFKC and lower case, ignoring
// spaces, `_` and `-` (tags cannot hold spaces). Tags come from Obsidian's metadata cache (body and
// frontmatter); no note is read.
function tagKey(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '');
}

function scopeTagNames(scopePath, aliases) {
  return new Set([noteTitle(scopePath), ...aliases].map(tagKey).filter(Boolean));
}

function hasScopeTag(cache, names) {
  if (!cache) return false;
  const tags = typeof getAllTags === 'function' ? getAllTags(cache) || []
    : [...(cache.tags || []).map(t => t.tag), ...[cache.frontmatter?.tags, cache.frontmatter?.tag].flat().filter(t => typeof t === 'string')];
  return tags.some(tag => String(tag).replace(/^#/, '').split('/').some(part => names.has(tagKey(part))));
}

function scopeTagged(app, scopePath, aliases) {
  const names = scopeTagNames(scopePath, aliases);
  const tagged = new Set();
  for (const file of app.vault.getMarkdownFiles()) {
    if (hasScopeTag(app.metadataCache.getFileCache(file), names)) tagged.add(file.path);
  }
  tagged.delete(scopePath);
  return tagged;
}

// Whether notes that changed (edited, created, renamed or deleted; checked once Obsidian has
// resolved their links) can change a Project/Area's notes: the Project note itself, a note that was
// in it, a note that links to it or that it links to now, a note with its tag, or a note with the
// same name (links may now go there instead).
function scopeAffected(app, scope, changed) {
  const links = app.metadataCache.resolvedLinks || {};
  const has = (targets, key) => !!targets && Object.prototype.hasOwnProperty.call(targets, key);
  const name = noteTitle(scope.path).toLowerCase();
  for (const path of changed) {
    if (path === scope.path || scope.members.has(path) || scope.tagged.has(path)) return true;
    if (has(links[path], scope.path) || has(links[scope.path], path)) return true;
    if (noteTitle(path).toLowerCase() === name) return true;
    const file = app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile && hasScopeTag(app.metadataCache.getFileCache(file), scope.names)) return true;
  }
  return false;
}

// How many notes and links the link graph has; counted without copying it.
function linkGraphSize(resolvedLinks, unresolvedLinks) {
  let size = 0;
  for (const links of [resolvedLinks, unresolvedLinks]) {
    for (const source in links || {}) { size++; for (const target in links[source] || {}) size++; }
  }
  return size;
}

// Whether kept link ranks can still be used: nothing changed since, or the changes are recent
// (under RANK_MAX_AGE) and left the number of notes and links the same.
function ranksFresh(cache, { dirty, now, size }, maxAge = RANK_MAX_AGE) {
  if (!cache) return false;
  if (!dirty) return true;
  return now - cache.at < maxAge && size === cache.size;
}

function snapshotKey(file) {
  return JSON.stringify([file.path, file.stat.mtime, file.stat.size]);
}

// 2hop-links-plus copies this into src/cardPreview.ts; tell its session when it changes.
function firstImage(app, file) {
  // MetadataCache already knows wiki/Markdown image embeds and their source order.
  // No HTML embeds, network URLs, SVG, animation-specific formats or image scans.
  const embeds = app.metadataCache.getFileCache(file)?.embeds || [];
  for (const embed of embeds.slice(0, 100)) {
    let link = String(embed.link || '').split('|')[0].split('#')[0].trim();
    try { link = decodeURIComponent(link); } catch { continue; }
    if (!link || /^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(link) || /[\x00-\x1f]/.test(link)) continue;
    const image = app.metadataCache.getFirstLinkpathDest(link, file.path);
    if (!(image instanceof TFile) || !IMAGE_EXTENSIONS.has(image.extension.toLowerCase())) continue;
    // Do not decode an oversized first image just to make a small card.
    if (!Number.isFinite(image.stat.size) || image.stat.size <= 0 || image.stat.size > MAX_IMAGE_BYTES) return null;
    return image;
  }
  return null;
}

// File names (with and without extension, lower case) of attachments that changed, for embedsMayUse.
function attachmentNames(paths) {
  const names = new Set();
  for (const path of paths) {
    if (!path) continue;
    const name = String(path).split('/').pop().normalize('NFC').toLowerCase();
    names.add(name);
    names.add(name.replace(/\.[^.]*$/, ''));
  }
  return names;
}

// Whether a note's embeds (as firstImage reads them) may point at one of those attachments: the
// last part of the link names one of them. A quick check by name only; firstImage decides.
function embedsMayUse(embeds, names) {
  for (const embed of (embeds || []).slice(0, 100)) {
    let link = String(embed.link || '').split('|')[0].split('#')[0].trim();
    try { link = decodeURIComponent(link); } catch { continue; }
    const name = link.split('/').pop().normalize('NFC').toLowerCase();
    if (name && names.has(name)) return true;
  }
  return false;
}

// The scroll position that puts a remembered card back where it was: `offset` px from the top of the
// list, the card now `anchorTop` px from it at `scrollTop`. Without the card, the old scroll position.
function restoredScrollTop({ scrollTop, anchorTop, offset, fallback }) {
  if (!Number.isFinite(anchorTop) || !Number.isFinite(offset)) return Math.max(0, fallback || 0);
  return Math.max(0, scrollTop + anchorTop - offset);
}

// 2hop-links-plus copies this into src/cardPreview.ts; tell its session when it changes.
class PreviewStore {
  constructor(app) {
    this.app = app;
    this.cache = new Map();
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
    this.timer = null;
    this.disposed = false;
  }
  get(file) {
    const key = snapshotKey(file);
    if (!this.cache.has(key)) return undefined;
    const text = this.cache.get(key);
    this.cache.delete(key); this.cache.set(key, text);
    return text;
  }
  read(file, needed) {
    const cached = this.get(file);
    if (cached !== undefined) return Promise.resolve(cached);
    const key = snapshotKey(file);
    const existing = this.jobs.get(key);
    if (existing) { existing.checks.push(needed); return existing.promise; }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const job = { key, path: file.path, file, checks: [needed], promise, resolve };
    this.jobs.set(key, job); this.queue.push(job); this.schedule();
    return promise;
  }
  schedule() {
    if (this.disposed || this.timer !== null || !this.queue.length) return;
    // Let titles paint first; yield again between reads, even on a warm Vault cache.
    this.timer = setTimeout(() => { this.timer = null; this.drain(); }, 32);
  }
  drain() {
    while (!this.disposed && this.active < 2 && this.queue.length) {
      const job = this.queue.shift();
      const current = this.app.vault.getAbstractFileByPath(job.path);
      if (!(current instanceof TFile) || snapshotKey(current) !== job.key || !job.checks.some(check => check())) {
        this.jobs.delete(job.key); job.resolve(null); continue;
      }
      this.active++;
      Promise.resolve().then(() => this.app.vault.cachedRead(current)).then(body => {
        const latest = this.app.vault.getAbstractFileByPath(job.path);
        if (this.disposed || !(latest instanceof TFile) || snapshotKey(latest) !== job.key) return null;
        const text = excerpt(body);
        this.cache.set(job.key, text);
        while (this.cache.size > MAX_CARDS) this.cache.delete(this.cache.keys().next().value);
        return text;
      }).catch(() => null).then(text => job.resolve(text)).finally(() => {
        this.active--; this.jobs.delete(job.key); this.schedule();
      });
    }
  }
  dispose() {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    for (const job of this.queue) job.resolve(null);
    this.queue = []; this.jobs.clear(); this.cache.clear();
  }
}

function defaultBase() {
  return 'filters:\n  and:\n    - file.ext == "md"\nviews:\n  - type: ' + VIEW_TYPE +
    '\n    name: Home\n    order:\n      - file.name\n    sort:\n      - property: file.mtime\n        direction: DESC\n';
}

// Obsidian currently has no typed public command-dispatch API. Keep the small
// compatibility boundary here, feature-detected and invoked only on a user click.
function commandBridge(app) {
  const commands = app.commands;
  return commands && typeof commands.listCommands === 'function' &&
    typeof commands.executeCommandById === 'function' ? commands : null;
}

function checkbox(doc, text, checked, change) {
  const label = doc.createElement('label');
  label.className = 'palmwiki-check';
  const input = doc.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => change(input.checked));
  label.append(input, doc.createTextNode(text));
  return label;
}

function button(doc, text, action, className) {
  const el = doc.createElement('button');
  el.type = 'button';
  el.textContent = text;
  if (className) el.className = className;
  el.addEventListener('click', action);
  return el;
}

class PalmWikiHome extends Plugin {
  async onload() {
    // These page-relative times stay in memory. They do not measure screen presentation.
    this.startup = { start: globalThis.performance?.now() ?? 0 };
    const saved = await this.loadData();
    this.settings = { ...DEFAULTS };
    if (saved && typeof saved === 'object') {
      this.settings.homePath = safeHomePath(saved.homePath) || DEFAULTS.homePath;
      if (typeof saved.switchCommand === 'string' && saved.switchCommand.length < 512) this.settings.switchCommand = saved.switchCommand;
    }
    this.settings.showImages = saved?.showImages !== false;
    this.settings.initialCards = normalizeInitialCards(saved?.initialCards);
    this.settings.homeLabel = typeof saved?.homeLabel === 'string' ? saved.homeLabel.slice(0, 80) : '';
    this.settings.homeIcon = HOME_ICONS[saved?.homeIcon] ? saved.homeIcon : 'home';
    this.settings.searchPreview = saved?.searchPreview !== false;
    this.settings.bodySearchOrder = ['modified', 'name'].includes(saved?.bodySearchOrder) ? saved.bodySearchOrder : 'rank';
    this.settings.rankWeakDaily = saved?.rankWeakDaily !== false;
    this.settings.rankDownFolders = Array.isArray(saved?.rankDownFolders) ? saved.rankDownFolders.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim().replace(/\/+$/, '')) : [...DEFAULTS.rankDownFolders];
    this.settings.cardPopover = saved?.cardPopover !== false;
    this.settings.popupTrigger = saved?.popupTrigger === 'hover' ? 'hover' : 'mod';
    this.settings.popupCardsPosition = ['below', 'auto'].includes(saved?.popupCardsPosition) ? saved.popupCardsPosition : 'above';
    this.settings.cosensePaste = saved?.cosensePaste !== false;
    this.settings.searchExcludeFolders = Array.isArray(saved?.searchExcludeFolders)
      ? saved.searchExcludeFolders.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim().replace(/\/+$/, '')).slice(0, 50)
      : [...DEFAULTS.searchExcludeFolders];
    this.settings.favoriteScopes = Array.isArray(saved?.favoriteScopes)
      ? [...new Set(saved.favoriteScopes.filter(p => typeof p === 'string' && /\.md$/i.test(p) && p.length < 1024))].slice(0, MAX_FAVORITES)
      : [];
    this.scope = null; // In memory only: Home and back navigation keep it; restart starts at すべて.
    this.scopeCache = null;
    this.backlinksCache = null;
    this.rankCache = null; // { ranks, at, size }
    this.rankDirty = false;
    this.noteSearchCache = null; // { map, excludedKey, sourceCount }
    this.noteSearchList = null;
    this.activeBodySearches = 0;
    this.warmupTimer = null;
    this.warmupReadTimer = null;
    this.warmupState = null;
    this.warmupReadState = null;
    this.linkChanges = new Set(); // notes changed since Obsidian last resolved the links
    this.attachmentChanges = new Set();
    this.attachmentTimer = null;
    this.homePositions = new WeakMap(); // tab → where its Home list was, kept in memory only
    this.previews = new PreviewStore(this.app);
    this.disposed = false;
    this.bars = new Map();
    this.cardViews = new Set();
    this.homePromise = null;
    this.syncTimer = null;
    this.saveChain = Promise.resolve();
    if (typeof this.registerBasesView !== 'function' || typeof BasesView !== 'function') {
      new Notice('PalmWiki HomeにはBasesビュー対応版のObsidianが必要です。');
      return;
    }
    this.registerBasesView(VIEW_TYPE, {
      name: 'PalmWiki cards', icon: 'layout-grid',
      factory: (controller, container) => new LiteCards(controller, container, this),
    });
    this.addSettingTab(new LiteSettings(this.app, this));
    // Cards join Obsidian's page preview (and Hover Editor) like other links: Cmd+hover by default,
    // adjustable under Settings → Page preview.
    if (typeof this.registerHoverLinkSource === 'function') {
      this.registerHoverLinkSource(HOVER_SOURCE, { display: 'PalmWiki Home', defaultMod: true });
      // Clicking the light card popup asks for the editable preview, so no Cmd is needed there.
      this.registerHoverLinkSource(HOVER_EDIT_SOURCE, { display: 'PalmWiki Home（軽いプレビューから編集へ）', defaultMod: false });
    }
    this.cardPopover = new CardPopover(this);
    this.patchPendingTitles();
    // Command ids match PalmWiki Home 0.x so existing hotkeys keep working.
    this.addCommand({ id: 'open-home', name: 'Open home', callback: () => void this.openHome() });
    this.addCommand({ id: 'focus-search', name: 'Open search', callback: () => this.openSearch() });
    this.addCommand({ id: 'open-unified-search', name: 'Open unified search', callback: () => this.openUnifiedSearch() });
    this.addCommand({ id: 'open-switcher', name: 'Open page switcher', callback: () => this.runExternal('switchCommand') });
    this.addCommand({ id: 'open-scope', name: 'Open project or area', callback: () => this.openScopePicker(null, true) });
    this.setupPaste();
    this.addRibbonIcon('home', 'PalmWiki Home', () => void this.openHome());
    this.addRibbonIcon('search', '検索', () => this.openSearch());
    const workspace = this.app.workspace;
    const early = Platform?.isMobile && !workspace.layoutReady;
    const listenForLayout = () => {
      for (const name of ['layout-change', 'active-leaf-change', 'file-open', 'window-open', 'window-close']) {
        this.registerEvent(workspace.on(name, file => {
          if (this.startup.ready == null) {
            if (name === 'file-open' && file && this.pendingHome !== 'loading') this.pendingHome = false;
            this.syncBars();
            return;
          }
          this.scheduleBars();
          // A Home that was hidden catches up once it shows again.
          for (const view of this.cardViews) if (view.stale || view.imagesStale) view.scheduleViewport();
        }));
      }
    };
    if (early) {
      listenForLayout();
      this.mountLoadingBar(globalThis.document);
      this.syncBars();
      if (Platform?.isPhone && !this.loadingBar) {
        this.startupFrame = globalThis.requestAnimationFrame?.(() => {
          this.startupFrame = null;
          if (this.disposed || this.startup.ready != null) return;
          this.mountLoadingBar(globalThis.document);
          this.syncBars();
        });
      }
    }
    workspace.onLayoutReady(() => {
      if (this.disposed) return;
      this.startup.ready = globalThis.performance?.now() ?? 0;
      if (!early) listenForLayout();
      else {
        // Early input may have seen an incomplete vault before its events were available.
        this.invalidateSearchCache();
        this.invalidateRanks();
        this.backlinksCache = null;
      }
      this.registerEvent(this.app.metadataCache.on('changed', file => {
        this.linkChanges.add(file.path);
        this.updateSearchNote(file);
        for (const view of this.cardViews) view.refreshImages(file.path);
      }));
      for (const name of ['create', 'modify', 'delete', 'rename']) {
        this.registerEvent(this.app.vault.on(name, (file, oldPath) => {
          if (!(file instanceof TFile)) return;
          // Count all Markdown files, including excluded ones, independently of display membership.
          const md = file.extension.toLowerCase() === 'md';
          const wasMd = name === 'rename' && /\.md$/i.test(oldPath);
          if (this.noteSearchCache && name !== 'modify') {
            const added = md && name !== 'delete';
            const removed = wasMd || (md && name === 'delete');
            this.noteSearchCache.sourceCount += Number(added) - Number(removed);
          }
          if (md) {
            if (name === 'delete') this.deleteSearchNote(file.path);
            else if (name === 'create' || name === 'rename') this.updateSearchNote(file, oldPath);
            if (name !== 'modify') { this.linkChanges.add(file.path); if (oldPath) this.linkChanges.add(oldPath); }
            return;
          }
          if (wasMd) {
            this.deleteSearchNote(oldPath);
            this.linkChanges.add(oldPath);
          }
          this.queueAttachment(file.path, oldPath);
        }));
      }
      // Scope membership follows links; favorites follow renamed or deleted notes.
      this.registerEvent(this.app.metadataCache.on('resolved', () => this.onLinksResolved()));
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.followRename(file, oldPath)));
      this.registerEvent(this.app.vault.on('delete', file => this.followDelete(file)));
      this.removeLoadingBar();
      this.syncBars(true);
      this.openSearchScreen?.workspaceReady?.();
      if (this.pendingHome) {
        this.clearHomeRequest();
        void this.openHome();
      }
      this.scheduleIdleWarmup();
    });
  }

  initialCards() {
    return normalizeInitialCards(this.settings?.initialCards);
  }

  invalidateSearchCache() {
    // A settings change also invalidates a partly built list.
    const st = this.warmupState;
    if (st?.notesFiles) st.notesFiles = st.notesMap = st.touched = null;
    this.noteSearchCache = null;
    this.noteSearchList = null;
  }

  updateSearchNote(file, oldPath) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return;
    if (oldPath) this.deleteSearchNote(oldPath);
    const st = this.warmupState;
    if (st?.touched) {
      st.touched.add(file.path);
      this.putSearchNote(st.notesMap, file);
    }
    const cache = this.noteSearchCache;
    if (!cache) return;
    this.putSearchNote(cache.map, file);
    this.noteSearchList = null;
  }

  putSearchNote(map, file) {
    if (inFolders(file.path, this.settings.searchExcludeFolders) || this.app.metadataCache.isUserIgnored?.(file.path)) {
      map.delete(file.path);
    } else {
      map.set(file.path, makeSearchNote(this.app, file));
    }
  }

  deleteSearchNote(path) {
    const st = this.warmupState;
    if (st?.touched) {
      st.touched.add(path);
      st.notesMap.delete(path);
    }
    const cache = this.noteSearchCache;
    if (!cache) return;
    if (cache.map.delete(path)) this.noteSearchList = null;
  }

  getSearchableNotes() {
    const excluded = this.settings.searchExcludeFolders;
    const excludedKey = JSON.stringify(excluded);
    const mdFiles = this.app.vault.getMarkdownFiles();
    if (this.noteSearchCache && this.noteSearchCache.excludedKey === excludedKey && this.noteSearchCache.sourceCount === mdFiles.length) {
      if (!this.noteSearchList) this.noteSearchList = [...this.noteSearchCache.map.values()];
      return this.noteSearchList;
    }
    const map = new Map();
    for (const file of mdFiles) this.putSearchNote(map, file);
    this.noteSearchCache = { map, excludedKey, sourceCount: mdFiles.length };
    this.noteSearchList = [...map.values()];
    return this.noteSearchList;
  }

  // Starts well after startup so launching Obsidian stays light. All devices warm lightweight
  // metadata (fold table, titles/aliases, backlinks, link ranks); desktop also gently warms
  // Obsidian's own cachedRead cache during idle time without PalmWiki Home storing any note text.
  scheduleIdleWarmup() {
    if (this.disposed || this.warmupTimer !== null) return;
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      if (this.disposed) return;
      this.warmupState = { phase: 'fold', notesFiles: null, notesIdx: 0, notesMap: null, notesKey: '', ranker: null, rankSize: 0 };
      this.runWarmupStep();
    }, WARMUP_START_MS);
  }

  runWarmupStep() {
    if (this.disposed || !this.warmupState) return;
    if (this.activeBodySearches > 0 || (typeof document !== 'undefined' && document.hidden)) {
      this.warmupTimer = setTimeout(() => { this.warmupTimer = null; this.runWarmupStep(); }, WARMUP_BUSY_PAUSE_MS);
      return;
    }
    const st = this.warmupState;
    if (st.phase === 'fold') {
      if (searchFoldTable()) { st.phase = 'notes'; }
      this.warmupTimer = setTimeout(() => { this.warmupTimer = null; this.runWarmupStep(); }, WARMUP_STEP_MS);
      return;
    }
    if (st.phase === 'notes') {
      const excluded = this.settings.searchExcludeFolders;
      const excludedKey = JSON.stringify(excluded);
      if (!st.notesFiles) {
        if (this.noteSearchCache && this.noteSearchCache.excludedKey === excludedKey) {
          st.phase = 'rank';
          this.warmupTimer = setTimeout(() => { this.warmupTimer = null; this.runWarmupStep(); }, WARMUP_STEP_MS);
          return;
        }
        st.notesFiles = this.app.vault.getMarkdownFiles();
        st.notesIdx = 0;
        st.notesMap = new Map();
        st.notesKey = excludedKey;
        // Vault events update the partial map directly. The initial file list may still
        // contain a deleted file or an older object for a path that has been reused.
        st.touched = new Set();
      }
      const end = Math.min(st.notesFiles.length, st.notesIdx + WARMUP_NOTES_BATCH);
      for (; st.notesIdx < end; st.notesIdx++) {
        const file = st.notesFiles[st.notesIdx];
        if (!st.touched.has(file.path)) this.putSearchNote(st.notesMap, file);
      }
      if (st.notesIdx >= st.notesFiles.length) {
        if (!this.noteSearchCache && st.notesKey === excludedKey) {
          const sourceCount = st.touched.size ? this.app.vault.getMarkdownFiles().length : st.notesFiles.length;
          this.noteSearchCache = { map: st.notesMap, excludedKey: st.notesKey, sourceCount };
          this.noteSearchList = null;
        }
        st.notesFiles = null;
        st.notesMap = null;
        st.touched = null;
        st.phase = 'rank';
      }
      this.warmupTimer = setTimeout(() => { this.warmupTimer = null; this.runWarmupStep(); }, WARMUP_STEP_MS);
      return;
    }
    if (st.phase === 'rank') {
      if (!this.backlinksCache) this.backlinksCache = buildBacklinks(this.app.metadataCache.resolvedLinks);
      const { resolvedLinks, unresolvedLinks } = this.app.metadataCache;
      if (!st.ranker) {
        const now = Date.now();
        const size = this.rankCache && this.rankDirty ? linkGraphSize(resolvedLinks, unresolvedLinks) : this.rankCache?.size;
        if (ranksFresh(this.rankCache, { dirty: this.rankDirty, now, size })) {
          this.warmupState = null;
          this.scheduleReadWarmup();
          return;
        }
        const daily = this.settings.rankWeakDaily ? dailyFolder(this.app) : null;
        st.rankSize = size ?? linkGraphSize(resolvedLinks, unresolvedLinks);
        st.ranker = createLinkRanksStepper(resolvedLinks, unresolvedLinks, {
          weakSources: path => !!daily && path.startsWith(daily),
        });
      }
      const done = st.ranker.step(WARMUP_RANK_ROUNDS);
      if (done) {
        if (!this.rankCache || this.rankDirty) {
          const ranks = st.ranker.result();
          const down = this.settings.rankDownFolders;
          if (down.length) for (const [path, rank] of ranks) if (inFolders(path, down)) ranks.set(path, rank / 10);
          this.rankCache = { ranks, at: Date.now(), size: st.rankSize };
          this.rankDirty = false;
        }
        this.warmupState = null;
        this.scheduleReadWarmup();
        return;
      }
      this.warmupTimer = setTimeout(() => { this.warmupTimer = null; this.runWarmupStep(); }, WARMUP_STEP_MS);
    }
  }

  // Desktop only: gently warms Obsidian's own bounded cachedRead cache so the first body search
  // feels as fast as subsequent ones. Never runs on mobile, and never keeps note text in this plugin.
  scheduleReadWarmup() {
    if (this.disposed || Platform?.isMobile || this.warmupReadTimer !== null || this.warmupReadState) return;
    this.warmupReadTimer = setTimeout(() => {
      this.warmupReadTimer = null;
      if (this.disposed || Platform?.isMobile) return;
      const limit = Number.isFinite(this.app.vault.cacheLimit) && this.app.vault.cacheLimit > 0 ? this.app.vault.cacheLimit : 65536;
      const files = searchableFiles(this.app, this.settings.searchExcludeFolders).filter(f => f.stat.size <= limit);
      this.warmupReadState = { files, index: 0, running: false };
      this.runReadWarmupStep();
    }, WARMUP_READ_DELAY_MS);
  }

  runReadWarmupStep() {
    const st = this.warmupReadState;
    if (this.disposed || Platform?.isMobile || !st || st.running) return;
    if (st.index >= st.files.length) { this.warmupReadState = null; return; }
    if (this.activeBodySearches > 0 || (typeof document !== 'undefined' && document.hidden)) {
      this.warmupReadTimer = setTimeout(() => { this.warmupReadTimer = null; this.runReadWarmupStep(); }, WARMUP_BUSY_PAUSE_MS);
      return;
    }
    const batch = st.files.slice(st.index, st.index + WARMUP_READ_BATCH);
    st.index += batch.length;
    st.running = true;
    void Promise.all(batch.map(file => Promise.resolve().then(() => this.app.vault.cachedRead(file)).catch(() => null))).then(() => {
      st.running = false;
      if (this.disposed || this.warmupReadState !== st) return;
      if (st.index >= st.files.length) { this.warmupReadState = null; return; }
      this.warmupReadTimer = setTimeout(() => { this.warmupReadTimer = null; this.runReadWarmupStep(); }, WARMUP_READ_PAUSE_MS);
    });
  }

  cancelWarmup() {
    if (this.warmupTimer !== null) { clearTimeout(this.warmupTimer); this.warmupTimer = null; }
    if (this.warmupReadTimer !== null) { clearTimeout(this.warmupReadTimer); this.warmupReadTimer = null; }
    this.warmupState = null;
    this.warmupReadState = null;
  }

  setupPaste() {
    this.registerEvent(this.app.workspace.on('editor-paste', (evt, editor) => this.onPaste(evt, editor)));
    // Before Obsidian's own Cmd+Shift+V (paste without formatting), which this replaces in notes.
    if (typeof document !== 'undefined') this.registerDomEvent(document, 'keydown', evt => this.onPasteKey(evt), { capture: true });
    // For iPhone and iPad without a keyboard: the same as Cmd+Shift+V from the command list or a toolbar.
    this.addCommand({ id: 'paste-as-link', name: 'Paste URL as titled link', editorCallback: editor => void this.pasteSpecial(editor) });
  }

  onPaste(evt, editor) {
    if (!this.settings.cosensePaste || evt.defaultPrevented || !editor) return;
    const text = evt.clipboardData?.getData('text/plain') ?? '';
    const from = editor.getCursor('from'), to = editor.getCursor('to');
    const line = editor.getLine(from.line);
    const embed = videoEmbedUrl(text);
    if (embed && emptyLineAt(line.slice(0, from.ch), editor.getLine(to.line).slice(to.ch))) {
      evt.preventDefault();
      editor.replaceSelection(`![](${embed})`);
      return;
    }
    const prefix = quotePrefix(line);
    if (!prefix || from.ch < prefix.length) return;
    // Obsidian pastes first (it turns copied web pages into Markdown); then the new lines join the quote.
    setTimeout(() => this.continueQuote(editor, from.line, prefix), 0);
  }

  continueQuote(editor, fromLine, prefix) {
    const toLine = editor.getCursor('to').line;
    if (toLine <= fromLine) return;
    const lines = [];
    for (let i = fromLine + 1; i <= toLine; i++) lines.push(editor.getLine(i));
    const edits = quoteEdits(lines, fromLine, toLine, prefix);
    if (!edits.length) return;
    editor.transaction({ changes: edits.map(e => ({ from: { line: e.line, ch: 0 }, to: { line: e.line, ch: 0 }, text: e.insert })) });
  }

  onPasteKey(evt) {
    if (!this.settings.cosensePaste || evt.altKey || !evt.shiftKey || !(evt.metaKey || evt.ctrlKey)) return;
    if ((evt.key || '').toLowerCase() !== 'v') return;
    const editor = this.app.workspace.activeEditor?.editor;
    if (!editor || typeof editor.hasFocus !== 'function' || !editor.hasFocus()) return;
    evt.preventDefault();
    evt.stopPropagation();
    void this.pasteSpecial(editor);
  }

  async pasteSpecial(editor) {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { new Notice('クリップボードを読めませんでした。'); return; }
    if (!text) return;
    const url = text.trim();
    if (!SINGLE_URL.test(url)) {
      // Plain text as Obsidian's paste without formatting would give, staying in a quote.
      const from = editor.getCursor('from');
      const prefix = quotePrefix(editor.getLine(from.line));
      editor.replaceSelection(text);
      if (prefix && from.ch >= prefix.length) this.continueQuote(editor, from.line, prefix);
      return;
    }
    const embed = videoEmbedUrl(url);
    if (embed) { editor.replaceSelection(`![](${embed})`); return; }
    // X posts go to PalmWiki X posts (card image and text) when it is on; else the URL.
    if (isTweetUrl(url)) {
      const xPosts = this.app.plugins?.plugins?.['palmwiki-x-posts'];
      if (typeof xPosts?.pasteTweet === 'function') { await xPosts.pasteTweet(editor, url); return; }
      editor.replaceSelection(url);
      return;
    }
    // The URL goes in at once; the title replaces it when the page answers, unless it was edited.
    const start = editor.getCursor('from');
    editor.replaceSelection(url);
    const end = { line: start.line, ch: start.ch + url.length };
    const title = await fetchPageTitle(url);
    if (!title || editor.getRange(start, end) !== url) return;
    editor.replaceRange(titledLink(title, url), start, end);
  }

  // Switching a tab between Home (a Bases view) and a note makes a new view, and while it loads its
  // file (tens of ms) Obsidian shows 「ファイルがありません」 in the header and the tab. Until the
  // file is set, the name of the file being opened is shown instead. Prototype methods of public API
  // classes, wrapped and unwrapped as monkey-around does: if another plugin wrapped them after us,
  // our wrapper is only switched off.
  patchPendingTitles() {
    const pending = new WeakMap(); // leaf → name of the file it is opening
    const nameOf = path => (typeof path === 'string' ? path.split('/').pop().replace(/\.(md|base|canvas)$/i, '') : '');
    this.wrapMethod(WorkspaceLeaf?.prototype, 'setViewState', original => function (viewState, ...rest) {
      const name = nameOf(viewState?.state?.file);
      if (name) pending.set(this, name);
      const done = () => { if (pending.get(this) === name) pending.delete(this); };
      const result = original.call(this, viewState, ...rest);
      Promise.resolve(result).then(done, done);
      return result;
    });
    this.wrapMethod(FileView?.prototype, 'getDisplayText', original => function (...args) {
      if (!this.file && this.leaf && pending.has(this.leaf)) return pending.get(this.leaf);
      return original.apply(this, args);
    });
  }

  wrapMethod(target, name, make) {
    const original = target?.[name];
    if (typeof original !== 'function') return;
    let active = true;
    const inner = make(original);
    const wrapper = function (...args) { return active ? inner.apply(this, args) : original.apply(this, args); };
    target[name] = wrapper;
    this.register(() => {
      active = false;
      if (target[name] === wrapper) target[name] = original;
    });
  }

  // Rebuilds every bar, e.g. after the Home button's text or icon changed.
  refreshBars() {
    for (const record of this.bars.values()) { record.observer?.disconnect(); record.resize?.disconnect(); record.header?.classList?.remove('palmwiki-has-nav'); record.bar.remove(); }
    this.bars.clear();
    this.syncBars();
  }

  scheduleBars() {
    if (this.disposed || this.syncTimer !== null) return;
    this.syncTimer = setTimeout(() => { this.syncTimer = null; this.syncBars(); }, 50);
  }

  makeBar(doc, slot, leaf, loading = false) {
    const bar = doc.createElement('div');
    bar.className = slot ? 'palmwiki-lite-nav is-in-header' : 'palmwiki-lite-nav';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'PalmWiki navigation');
    // Obsidian can paint the placeholder before it has added the plugin stylesheet.
    if (loading) Object.assign(bar.style, { display: 'flex', alignItems: 'center', marginLeft: '4px', flexShrink: '0' });
    // The Vault's name (or the set text) with an icon opens Home; search is an icon. In the header,
    // the same class as the native buttons, so the theme styles them alike.
    const homeLabel = this.settings.homeLabel.trim() || this.app.vault.getName();
    const actions = [
      [this.settings.homeIcon, homeLabel, 'Home', 'palmwiki-lite-nav-home', () => this.requestHome(bar, leaf, loading)],
      ['search', '', '検索', 'palmwiki-lite-nav-search', () => this.openSearch(leaf)],
    ];
    for (const [icon, label, name, kind, action] of actions) {
      const activation = loading ? this.startupActivation(bar, action) : null;
      const el = button(doc, '', activation?.click || action, `${slot ? 'clickable-icon ' : ''}palmwiki-lite-nav-button ${kind}`);
      el.setAttribute('aria-label', name === 'Home' ? `Home（${homeLabel}）` : name);
      el.title = name === 'Home' ? `Home（${homeLabel}）` : name;
      const iconEl = doc.createElement('span');
      iconEl.setAttribute('aria-hidden', 'true');
      setIcon(iconEl, icon);
      if (!iconEl.firstChild && icon !== 'home') setIcon(iconEl, 'home'); // an icon this Obsidian lacks
      el.append(iconEl);
      if (loading) {
        activation.listen(el);
        Object.assign(el.style, {
          width: 'var(--touch-size-m, 44px)', minHeight: 'var(--touch-size-m, 44px)',
          pointerEvents: 'auto', touchAction: 'manipulation',
        });
      } else if (label) {
        const text = doc.createElement('span');
        text.className = 'palmwiki-lite-nav-label';
        text.textContent = label;
        el.append(text);
      }
      bar.append(el);
    }
    return bar;
  }

  // The temporary header may be torn down between the release and the synthesized click.
  // Only its own two buttons need this shortcut. Keyboard and accessibility clicks still work.
  startupActivation(bar, action) {
    let press = null;
    let seenPointer = false;
    const active = () => !this.disposed && this.loadingBar === bar && this.startup.ready == null;
    const moved = evt => Math.hypot(evt.clientX - press.x, evt.clientY - press.y) > 10;
    return {
      click: evt => {
        if (active() && (!seenPointer || evt.detail === 0)) action();
      },
      listen: el => {
        el.addEventListener('pointerdown', evt => {
          seenPointer = true;
          press = null;
          if (!active() || !evt.isPrimary || evt.button !== 0) return;
          this.startup.press ??= globalThis.performance?.now() ?? 0;
          press = { id: evt.pointerId, x: evt.clientX, y: evt.clientY, time: evt.timeStamp };
        });
        el.addEventListener('pointermove', evt => {
          if (press && (press.id !== evt.pointerId || moved(evt))) press = null;
        });
        el.addEventListener('pointercancel', () => { press = null; });
        el.addEventListener('pointerup', evt => {
          const tap = active() && press && evt.pointerId === press.id
            && evt.timeStamp - press.time < 800 && !moved(evt);
          press = null;
          if (tap) action();
        });
      },
    };
  }

  // On phones the scrollable startup screen can precede the first workspace leaf.
  // Use only its existing header, without enabling native actions or changing the note.
  mountLoadingBar(doc) {
    if (this.disposed || !Platform?.isPhone || this.startup.ready != null || this.loadingBar?.isConnected) return;
    const left = doc?.querySelector?.('.app-container.mod-loading .view-header .view-header-left');
    if (!left) {
      this.startup.surface = doc?.querySelector?.('.app-container.mod-loading') ? '起動画面'
        : doc?.querySelector?.('iframe[srcdoc]') ? '先行表示' : '画面の復元前';
      return;
    }
    if (left.querySelector('.palmwiki-lite-nav')) return;
    const bar = this.makeBar(doc, left, undefined, true);
    bar.className += ' is-starting';
    left.append(bar);
    this.loadingBar = bar;
    this.startup.loading = globalThis.performance?.now() ?? 0;
  }

  requestHome(bar, leaf, loading) {
    if (this.disposed || (loading && this.loadingBar !== bar)) return;
    if (!Platform?.isPhone || this.startup.ready != null) return void this.openHome(leaf);
    // The phone can replace its header just before the restored file's own file-open.
    // Both headers share one request until the destination is stable.
    this.pendingHome = 'loading';
    this.startup.homeTap ??= globalThis.performance?.now() ?? 0;
    this.pendingHomeBar = bar;
    bar.setAttribute('aria-busy', 'true');
  }

  clearHomeRequest() {
    this.pendingHome = false;
    this.pendingHomeBar?.removeAttribute('aria-busy');
    this.pendingHomeBar = null;
    this.loadingBar?.removeAttribute('aria-busy');
  }

  removeLoadingBar() {
    this.loadingBar?.remove();
    this.loadingBar = null;
    if (this.startupFrame != null) globalThis.cancelAnimationFrame?.(this.startupFrame);
    this.startupFrame = null;
  }

  syncBars(initial = false) {
    if (this.disposed) return;
    const early = this.startup.ready == null;
    const live = new Set();
    const visit = leaf => {
      if (leaf.isDeferred) return; // Never eagerly load background tabs.
      const root = leaf.view?.containerEl;
      if (!root?.isConnected || root.closest('.popover, .hover-popover')) return;
      const split = typeof leaf.getRoot === 'function' ? leaf.getRoot() : null;
      if (split && (split === this.app.workspace.leftSplit || split === this.app.workspace.rightSplit)) return;
      live.add(leaf);
      // Keep our buttons inside the standard header's safe area even when the phone hides
      // back/forward. A hidden navigation group still supplies the insertion point.
      const nav = root.querySelector?.(':scope > .view-header .view-header-nav-buttons');
      if (early && !nav) return; // Never create a temporary strip outside the phone's safe area.
      if (early && this.loadingBar && (this.loadingBar.parentElement === nav.parentElement
        || nav.closest('.view-header')?.contains(this.loadingBar))) return;
      const slot = nav || null;
      const previous = this.bars.get(leaf);
      if (previous?.root === root && previous.view === leaf.view && previous.slot === slot
        && (slot ? previous.bar.previousElementSibling === slot : previous.bar.parentElement === root)) { previous.update?.(); return; }
      previous?.observer?.disconnect();
      previous?.resize?.disconnect();
      previous?.header?.classList?.remove('palmwiki-has-nav');
      previous?.bar.remove();
      const doc = root.ownerDocument;
      const bar = this.makeBar(doc, slot, leaf);
      // Own buttons only, rather than patching another plugin's title/search DOM.
      if (slot) slot.after(bar); else root.prepend(bar);
      if (slot && (initial || early)) this.startup.header ??= globalThis.performance?.now() ?? 0;
      const Observer = doc.defaultView?.MutationObserver;
      const watched = slot ? slot.parentElement : root;
      const observer = Observer ? new Observer(() => {
        if (!bar.isConnected || bar.parentElement !== watched) this.scheduleBars();
      }) : null;
      observer?.observe(watched, { childList: true }); // No subtree/global DOM observer.
      if (slot) observer?.observe(root, { childList: true }); // a rebuilt header
      // The page title stays centred over the whole header (CSS gives both sides equal room); when
      // the left side would not fit in its half beside the title, the Home button drops its text.
      const header = slot?.closest('.view-header');
      header?.classList?.add('palmwiki-has-nav');
      const left = slot?.parentElement;
      const title = header?.querySelector(':scope > .view-header-title-container');
      let fullLeft = 0;
      const update = () => {
        if (!header || !left || !bar.isConnected) return;
        if (!bar.classList.contains('is-compact')) fullLeft = left.scrollWidth;
        const side = (header.getBoundingClientRect().width - (title?.scrollWidth || 0)) / 2;
        bar.classList.toggle('is-compact', fullLeft > side);
      };
      const Resize = doc.defaultView?.ResizeObserver;
      const resize = header && Resize ? new Resize(update) : null;
      resize?.observe(header);
      if (title) resize?.observe(title); // a new note's title
      this.bars.set(leaf, { root, view: leaf.view, bar, header, observer, resize, slot, update });
    };
    if (early) {
      // During restoration touch only the current view, never a deferred or background tab.
      const leaf = this.app.workspace.getMostRecentLeaf?.();
      if (leaf) visit(leaf);
      return;
    }
    this.app.workspace.iterateAllLeaves(visit);
    for (const [leaf, record] of this.bars) {
      if (!live.has(leaf)) {
        record.observer?.disconnect(); record.resize?.disconnect(); record.header?.classList?.remove('palmwiki-has-nav'); record.bar.remove(); this.bars.delete(leaf);
      }
    }
  }

  async openHome(sourceLeaf) {
    if (this.disposed) return;
    try {
      const path = safeHomePath(this.settings.homePath);
      if (!path) throw new Error('設定のHomeパスはVault内の.baseファイルにしてください。');
      // While the vault is loading an absent entry can mean "not yet discovered".
      // Defer creation until the normal startup path is safe.
      if (this.startup.ready == null && !this.app.vault.getAbstractFileByPath(path)) {
        this.pendingHome = true;
        return;
      }
      // Serialize first-click creation. Existing files are never overwritten.
      if (!this.homePromise) {
        const request = this.ensureHome(path);
        this.homePromise = request;
        request.finally(() => { if (this.homePromise === request) this.homePromise = null; }).catch(() => {});
      }
      const file = await this.homePromise;
      if (this.disposed || path !== this.settings.homePath || file.path !== path) return;
      let leaf = sourceLeaf || this.app.workspace.getMostRecentLeaf();
      if (!leaf || leaf.getViewState().pinned) leaf = this.app.workspace.getLeaf('tab');
      // The Home button starts at the top; going back to Home returns to where the list was.
      this.homePositions.delete(leaf);
      await leaf.openFile(file, { active: true });
      if (this.disposed) return;
      await this.app.workspace.revealLeaf(leaf);
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
      for (const view of this.cardViews) {
        if (leaf.view.containerEl.contains(view.root)) view.goFirst();
      }
      this.scheduleBars();
    } catch (error) {
      new Notice(`Homeを開けませんでした: ${error instanceof Error ? error.message : '不明なエラー'}`);
    }
  }

  async ensureHome(path) {
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing) {
      if (!(existing instanceof TFile) || existing.extension !== 'base') throw new Error('Homeパスが.baseファイルではありません。');
      return existing;
    }
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && !this.app.vault.getAbstractFileByPath(path.slice(0, slash))) {
      throw new Error('指定先フォルダがありません。既存フォルダを選んでください。');
    }
    return this.app.vault.create(path, defaultBase());
  }

  // Attachments that changed (often hundreds while syncing) are gathered and handled together.
  queueAttachment(path, oldPath) {
    if (this.disposed) return;
    this.attachmentChanges.add(path);
    if (oldPath) this.attachmentChanges.add(oldPath);
    if (this.attachmentTimer === null) this.attachmentTimer = setTimeout(() => this.flushAttachments(), ATTACHMENT_BATCH_MS);
  }

  flushAttachments() {
    if (this.attachmentTimer !== null) clearTimeout(this.attachmentTimer);
    this.attachmentTimer = null;
    const paths = this.attachmentChanges;
    this.attachmentChanges = new Set();
    if (this.disposed || !paths.size) return;
    for (const view of this.cardViews) view.refreshAttachments(paths);
  }

  // Obsidian has resolved the links again. The link rank is only marked as outdated (worked out again
  // when a body search needs it and it is old enough, see linkRanks()); a Project/Area's notes are
  // worked out again only when a changed note can change them.
  onLinksResolved() {
    const changed = this.linkChanges;
    this.linkChanges = new Set();
    // A ranker is a snapshot. Do not let an old in-flight calculation clear a
    // newer change, even if only the link destinations changed (same graph size).
    if (changed.size) {
      this.rankDirty = true;
      this.backlinksCache = null;
      if (this.warmupState) this.warmupState.ranker = null;
    }
    if (this.disposed || !this.scope || !changed.size) return;
    if (this.scopeCache?.path === this.scope && !scopeAffected(this.app, this.scopeCache, changed)) return;
    this.scopeCache = null;
    for (const view of this.cardViews) view.onDataUpdated();
  }

  backlinks() {
    if (!this.backlinksCache) this.backlinksCache = buildBacklinks(this.app.metadataCache.resolvedLinks);
    return this.backlinksCache;
  }

  currentScope() {
    if (!this.scope) return null;
    if (this.scopeCache?.path !== this.scope) {
      const aliases = this.aliasesOf(this.scope);
      this.scopeCache = { path: this.scope, members: scopeMembers(this.app, this.scope, this.backlinks()),
        tagged: scopeTagged(this.app, this.scope, aliases), names: scopeTagNames(this.scope, aliases) };
    }
    return this.scopeCache;
  }

  // The notes of the chosen Project/Area for the body search: linked either way, or tagged with its name.
  scopePaths(path) {
    const scope = this.scope === path ? this.currentScope() : { members: scopeMembers(this.app, path, this.backlinks()), tagged: scopeTagged(this.app, path, this.aliasesOf(path)) };
    return new Set([...scope.members, ...scope.tagged]);
  }

  aliasesOf(path) {
    const file = this.app.vault.getAbstractFileByPath(path);
    const frontmatter = file instanceof TFile ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
    return [frontmatter?.aliases, frontmatter?.alias].flat().filter(alias => typeof alias === 'string' && alias.trim());
  }

  setScope(path) {
    if (this.disposed) return;
    const next = path && this.app.vault.getAbstractFileByPath(path) instanceof TFile ? path : null;
    this.scope = next;
    this.scopeCache = null;
    for (const view of this.cardViews) view.resetScope();
  }

  toggleFavorite(path) {
    if (this.disposed || !path) return;
    const favorites = this.settings.favoriteScopes;
    this.settings.favoriteScopes = favorites.includes(path)
      ? favorites.filter(p => p !== path) : [...favorites, path].slice(0, MAX_FAVORITES);
    for (const view of this.cardViews) view.renderScopeBar();
    this.saveSettings().catch(() => new Notice('お気に入りを保存できませんでした。'));
  }

  followRename(file, oldPath) {
    if (!(file instanceof TFile) || file.extension !== 'md') return;
    const favorites = this.settings.favoriteScopes;
    const moved = favorites.includes(oldPath);
    if (moved) this.settings.favoriteScopes = favorites.map(p => p === oldPath ? file.path : p);
    if (this.scope === oldPath) { this.scope = file.path; this.scopeCache = null; }
    if (moved) this.saveSettings().catch(() => {});
    for (const view of this.cardViews) view.renderScopeBar();
  }

  followDelete(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return;
    const favorites = this.settings.favoriteScopes;
    if (favorites.includes(file.path)) {
      this.settings.favoriteScopes = favorites.filter(p => p !== file.path);
      this.saveSettings().catch(() => {});
    }
    if (this.scope === file.path) this.setScope(null);
    else for (const view of this.cardViews) view.renderScopeBar();
  }

  openScopePicker(leaf, goHome = false) {
    if (this.disposed || typeof FuzzySuggestModal !== 'function') return;
    new ScopePicker(this.app, this, path => {
      this.setScope(path);
      if (goHome) void this.openHome(leaf || undefined);
    }).open();
  }

  // The 検索 button and Cmd+G open the unified search.
  openSearch(leaf) {
    this.openUnifiedSearch(leaf);
  }

  openUnifiedSearch(leaf) {
    if (this.disposed || typeof SuggestModal !== 'function') return;
    if (this.startup.ready == null) {
      if (this.openSearchScreen) return;
      this.startup.searchTap ??= globalThis.performance?.now() ?? 0;
    }
    if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.clearHomeRequest();
    new UnifiedSearch(this.app, this).open();
  }

  invalidateRanks() {
    this.rankCache = null;
    if (this.warmupState) this.warmupState.ranker = null;
  }

  // Link ranks are worked out when a body search needs them. After the links change they are kept
  // for up to RANK_MAX_AGE while the number of notes and links stays the same (an edit or a sync
  // rarely moves the order much), and worked out again after that.
  linkRanks() {
    const { resolvedLinks, unresolvedLinks } = this.app.metadataCache;
    const now = Date.now();
    const size = this.rankCache && this.rankDirty ? linkGraphSize(resolvedLinks, unresolvedLinks) : this.rankCache?.size;
    if (!ranksFresh(this.rankCache, { dirty: this.rankDirty, now, size })) {
      const daily = this.settings.rankWeakDaily ? dailyFolder(this.app) : null;
      const down = this.settings.rankDownFolders;
      const ranks = linkRanks(resolvedLinks, unresolvedLinks, {
        weakSources: path => !!daily && path.startsWith(daily),
      });
      // Notes in the folders set to sort lower keep a tenth of their rank.
      if (down.length) for (const [path, rank] of ranks) if (inFolders(path, down)) ranks.set(path, rank / 10);
      this.rankCache = { ranks, at: now, size: size ?? linkGraphSize(resolvedLinks, unresolvedLinks) };
      this.rankDirty = false;
    }
    return this.rankCache.ranks;
  }

  async createNote(name) {
    const title = name.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title) { new Notice('ノート名にできる文字がありません。'); return; }
    const parent = this.app.fileManager.getNewFileParent(this.app.workspace.getActiveFile()?.path || '');
    const folder = parent?.path && parent.path !== '/' ? parent.path + '/' : '';
    const path = typeof normalizePath === 'function' ? normalizePath(folder + title + '.md') : folder + title + '.md';
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!file) file = await this.app.vault.create(path, '');
    if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file, { active: true });
  }

  runExternal(key, leaf) {
    if (this.disposed) return;
    try {
      if (leaf) this.app.workspace.setActiveLeaf(leaf, { focus: true });
      const registry = commandBridge(this.app);
      const id = this.settings[key];
      if (!registry || !id || id.startsWith(`${this.manifest.id}:`) || !registry.listCommands().some(c => c.id === id)) {
        // No command chosen, or its plugin is off on this device: use Obsidian's own quick switcher.
        if (key === 'switchCommand' && registry?.listCommands().some(c => c.id === 'switcher:open') && registry.executeCommandById('switcher:open') !== false) return;
        new Notice('PalmWiki Homeの設定で、インストール済みの外部プラグインのコマンドを選んでください。');
        return;
      }
      if (!registry.executeCommandById(id)) new Notice('この画面では選択したコマンドを実行できません。');
    } catch {
      new Notice('外部コマンドの起動に失敗しました。プラグインと設定を確認してください。');
    }
  }

  saveSettings() {
    const snapshot = { ...this.settings };
    this.saveChain = this.saveChain.catch(() => {}).then(() => this.saveData(snapshot));
    return this.saveChain;
  }

  onunload() {
    this.disposed = true;
    this.removeLoadingBar();
    this.clearHomeRequest();
    this.openSearchScreen?.close?.();
    this.cancelWarmup();
    if (this.syncTimer !== null) clearTimeout(this.syncTimer);
    if (this.attachmentTimer !== null) clearTimeout(this.attachmentTimer);
    for (const record of this.bars?.values() || []) { record.observer?.disconnect(); record.resize?.disconnect(); record.header?.classList?.remove('palmwiki-has-nav'); record.bar.remove(); }
    this.bars?.clear();
    for (const view of [...(this.cardViews || [])]) view.dispose();
    this.cardViews?.clear();
    this.previews?.dispose();
    this.cardPopover?.dispose();
    this.backlinksCache = null;
    this.noteSearchCache = null;
    this.noteSearchList = null;
  }
}

class LiteCards extends BasesView {
  constructor(controller, parent, plugin) {
    super(controller);
    this.type = VIEW_TYPE;
    this.plugin = plugin;
    this.parent = parent;
    this.limit = plugin.initialCards();
    this.files = [];
    this.total = 0;
    this.cards = new Map();
    this.imageQueue = new Map();
    this.activeImages = new Set();
    this.imageTimer = null;
    this.renderFrame = null;
    this.viewportFrame = null;
    this.moreFrame = null;
    this.disposed = false;
    this.stale = false; // data arrived while hidden; worked out when shown again
    this.imagesStale = false; // attachments changed while hidden
    this.positionTimer = null;
    this.restoreChecked = false; // the remembered list position is looked at once, with the first notes
    this.leaf = null;
    this.lastScrollTop = parent.scrollTop;
    this.activePressCancel = null;
    this.hoverPopover = null; // Lets this view act as the hover parent for card previews.
    const doc = parent.ownerDocument;
    this.root = doc.createElement('div');
    this.root.className = 'palmwiki-lite-home';
    this.scopeBar = doc.createElement('div');
    this.scopeBar.className = 'palmwiki-scope';
    this.scopeSig = null;
    this.includeDaily = true;
    this.includeMentions = false;
    this.includeTagged = true;
    this.bodyQuery = '';
    this.queryTimer = null;
    this.scans = { mentions: null, body: null };
    this.status = doc.createElement('div');
    this.status.className = 'palmwiki-lite-status';
    this.status.setAttribute('role', 'status');
    this.grid = doc.createElement('div');
    this.grid.className = 'palmwiki-lite-grid';
    this.more = button(doc, '続きを表示', () => this.requestMore());
    this.more.className = 'palmwiki-lite-more';
    this.footer = doc.createElement('div');
    this.footer.className = 'palmwiki-lite-footer';
    this.footer.append(this.more);
    this.root.append(this.scopeBar, this.status, this.grid, this.footer);
    parent.append(this.root);
    const Observer = doc.defaultView?.IntersectionObserver;
    this.observer = Observer ? new Observer(entries => {
      for (const entry of entries) {
        const card = this.cards.get(entry.target.dataset.path);
        if (card && card.el === entry.target) this.setNear(card, entry.isIntersecting && this.visible());
      }
    }, { root: parent, rootMargin: '160px' }) : null;
    this.registerDomEvent(parent, 'scroll', () => {
      this.activePressCancel?.();
      this.plugin.cardPopover?.forget(this);
      const top = parent.scrollTop;
      const down = top > this.lastScrollTop;
      this.lastScrollTop = top;
      if (!this.observer || this.stale || this.imagesStale) this.scheduleViewport();
      this.schedulePosition();
      if (down && this.visible() && parent.scrollHeight - top - parent.clientHeight < 320) this.requestMore();
    }, { passive: true });
    this.registerDomEvent(doc, 'visibilitychange', () => this.scheduleViewport());
    this.registerDomEvent(doc.defaultView, 'resize', () => this.scheduleViewport());
    // A tab or pane that shows again gets its size back: catch up then.
    const Resize = doc.defaultView?.ResizeObserver;
    this.resizeObserver = Resize ? new Resize(() => { if (this.stale || this.imagesStale) this.scheduleViewport(); }) : null;
    this.resizeObserver?.observe(parent);
    plugin.cardViews.add(this);
    this.register(() => this.dispose());
  }

  visible() {
    return !this.disposed && !this.root.ownerDocument.hidden && this.root.isConnected &&
      this.parent.clientHeight > 0 && this.root.getClientRects().length > 0;
  }

  // While the Home is hidden (another tab, the app in the background), updates are only noted and
  // worked out once it shows again (scheduleViewport).
  onDataUpdated() {
    if (this.disposed || this.renderFrame !== null) return;
    this.renderFrame = this.root.ownerDocument.defaultView.requestAnimationFrame(() => {
      this.renderFrame = null;
      if (this.disposed) return;
      if (!this.visible()) { this.stale = true; return; }
      this.refreshWindow();
    });
  }

  refreshWindow() {
    if (this.disposed) return;
    this.stale = false;
    this.ensureScans();
    const saved = this.restoreChecked ? null : this.savedPosition();
    if (saved) this.limit = Math.min(MAX_CARDS, Math.max(this.limit, saved.limit));
    const window = cardWindow(this.data, this.limit, this.currentFilter());
    this.files = window.files; this.total = window.total;
    this.render();
    if (!this.restoreChecked && this.files.length) {
      this.restoreChecked = true;
      if (saved) this.restorePosition(saved);
    }
  }

  // The tab this Home is in: positions are remembered per tab, since Home and notes share a tab and
  // going back to Home builds a new view.
  ownerLeaf() {
    if (!this.leaf) this.app.workspace.iterateAllLeaves(leaf => { if (!this.leaf && leaf.view?.containerEl?.contains(this.root)) this.leaf = leaf; });
    return this.leaf;
  }

  positionKey() {
    return JSON.stringify([this.plugin.scope, this.includeDaily, this.includeMentions, this.includeTagged, this.bodyQuery]);
  }

  savedPosition() {
    const leaf = this.ownerLeaf();
    const saved = leaf ? this.plugin.homePositions.get(leaf) : null;
    return saved && saved.key === this.positionKey() ? saved : null;
  }

  schedulePosition() {
    if (this.disposed || this.positionTimer !== null) return;
    this.positionTimer = setTimeout(() => { this.positionTimer = null; this.rememberPosition(); }, POSITION_SAVE_MS);
  }

  // Notes the first card showing at the top of the list, and how far from the top it is.
  rememberPosition() {
    if (this.disposed || !this.visible() || !this.restoreChecked) return;
    const leaf = this.ownerLeaf();
    if (!leaf) return;
    const top = this.parent.scrollTop;
    if (top <= 0) { this.plugin.homePositions.delete(leaf); return; }
    const parentTop = this.parent.getBoundingClientRect().top;
    let anchor = null;
    let anchorTop = null;
    const shownCount = Math.min(this.limit, this.files.length);
    for (let i = 0; i < shownCount; i++) {
      const card = this.cards.get(this.files[i].path);
      if (!card) continue;
      const rect = card.el.getBoundingClientRect();
      if (rect.bottom > parentTop) { anchor = card; anchorTop = rect.top - parentTop; break; }
    }
    this.plugin.homePositions.set(leaf, { key: this.positionKey(), limit: this.limit, top,
      path: anchor?.path || null, offset: anchorTop });
  }

  restorePosition(saved) {
    const card = saved.path ? this.cards.get(saved.path) : null;
    const parentTop = this.parent.getBoundingClientRect().top;
    this.parent.scrollTop = restoredScrollTop({ scrollTop: this.parent.scrollTop,
      anchorTop: card ? card.el.getBoundingClientRect().top - parentTop : NaN, offset: saved.offset, fallback: saved.top });
    this.lastScrollTop = this.parent.scrollTop;
    this.scheduleViewport();
  }

  resetScope() {
    if (this.disposed) return;
    this.restoreChecked = true;
    this.limit = this.plugin.initialCards();
    this.parent.scrollTop = 0; this.lastScrollTop = 0;
    this.bodyQuery = '';
    this.scans = { mentions: null, body: null };
    this.refreshWindow();
  }

  currentFilter() {
    const scope = this.plugin.currentScope();
    const daily = this.includeDaily ? null : dailyFolder(this.app);
    if (!scope && !daily) return null;
    const mentions = scope && this.includeMentions ? this.scans.mentions?.hits : null;
    const body = scope && this.bodyQuery ? this.scans.body?.hits : null;
    return {
      head: scope?.path || null,
      accept: file => (!daily || file.path === scope?.path || !file.path.startsWith(daily)) &&
        (!scope || this.inScope(scope, file.path) || !!mentions?.has(file.path)) &&
        (!body || body.has(file.path)),
    };
  }

  // A Project/Area's own notes: linked to or from it, and (by default) tagged with its name.
  inScope(scope, path) {
    return scope.members.has(path) || (this.includeTagged && scope.tagged.has(path));
  }

  // Bodies are read only for these opt-in filters, only while the Home is scoped,
  // and never kept: the hits are file paths for the current scope and wording.
  ensureScans() {
    const scope = this.plugin.currentScope();
    if (scope && this.includeMentions) {
      const terms = mentionTerms(noteTitle(scope.path), this.plugin.aliasesOf(scope.path));
      const key = JSON.stringify([scope.path, terms, this.includeTagged]);
      if (this.scans.mentions?.key !== key) {
        const files = markdownFiles(this.data).filter(file => !this.inScope(scope, file.path));
        this.startScan('mentions', key, files, text => terms.some(term => text.includes(term)));
      }
    } else this.scans.mentions = null;
    if (scope && this.bodyQuery) {
      const terms = queryTerms(this.bodyQuery);
      const mentions = this.includeMentions ? this.scans.mentions : null;
      const key = JSON.stringify([scope.path, terms, !!mentions, !!mentions?.done, this.includeTagged]);
      if (this.scans.body?.key !== key) {
        const files = markdownFiles(this.data).filter(file => this.inScope(scope, file.path) || !!mentions?.hits.has(file.path));
        this.startScan('body', key, files, text => terms.every(term => text.includes(term)));
      }
    } else this.scans.body = null;
  }

  startScan(kind, key, files, test) {
    const state = { key, hits: new Set(), checked: 0, total: files.length, done: false };
    this.scans[kind] = state;
    let next = 0;
    let painted = 0;
    let paintedHits = 0;
    const live = () => !this.disposed && this.scans[kind] === state;
    const worker = async () => {
      while (next < files.length && live()) {
        const file = files[next++];
        if (file.stat.size <= MAX_SCAN_BYTES) {
          try {
            if (test((await this.app.vault.cachedRead(file)).toLowerCase())) state.hits.add(file.path);
          } catch { /* unreadable notes are skipped */ }
        }
        state.checked++;
        if (live() && state.checked - painted >= 250) {
          painted = state.checked;
          if (state.hits.size !== paintedHits) { paintedHits = state.hits.size; this.refreshWindow(); }
          else this.updateStatus(Math.min(this.limit, this.files.length));
        }
      }
    };
    void Promise.all(Array.from({ length: SCAN_WORKERS }, worker)).then(() => {
      if (!live()) return;
      state.done = true;
      this.refreshWindow();
    });
  }

  setBodyQuery(value) {
    if (this.queryTimer !== null) clearTimeout(this.queryTimer);
    this.queryTimer = setTimeout(() => {
      this.queryTimer = null;
      const query = value.trim();
      if (this.disposed || query === this.bodyQuery) return;
      this.bodyQuery = query;
      this.limit = this.plugin.initialCards();
      this.refreshWindow();
    }, 300);
  }

  renderScopeBar() {
    if (this.disposed) return;
    const plugin = this.plugin;
    const scope = plugin.scope;
    const favorites = plugin.settings.favoriteScopes;
    const sig = JSON.stringify([scope, favorites, this.includeDaily, this.includeMentions, this.includeTagged]);
    if (sig === this.scopeSig) return;
    this.scopeSig = sig;
    const doc = this.root.ownerDocument;
    while (this.scopeBar.firstElementChild) this.scopeBar.firstElementChild.remove();
    const chips = doc.createElement('div');
    chips.className = 'palmwiki-scope-chips';
    chips.setAttribute('role', 'toolbar');
    chips.setAttribute('aria-label', 'プロジェクト・エリア');
    const chip = (label, path) => {
      const el = button(doc, label, () => plugin.setScope(path), 'palmwiki-scope-chip' + (path === scope ? ' is-active' : ''));
      el.setAttribute('aria-pressed', String(path === scope));
      el.title = path ? noteTitle(path) : 'すべてのノート';
      return el;
    };
    chips.append(chip('すべて', null));
    for (const path of favorites) chips.append(chip('★ ' + noteTitle(path), path));
    if (scope && !favorites.includes(scope)) chips.append(chip(noteTitle(scope), scope));
    const find = button(doc, '', () => plugin.openScopePicker(), 'palmwiki-scope-find');
    const icon = doc.createElement('span'); icon.setAttribute('aria-hidden', 'true'); setIcon(icon, 'search');
    find.append(icon, doc.createTextNode('プロジェクト・エリア'));
    find.setAttribute('aria-label', 'プロジェクト・エリアを検索して選ぶ');
    chips.append(find);
    this.scopeBar.append(chips);
    const options = doc.createElement('div');
    options.className = 'palmwiki-scope-options';
    const toggle = (key, value) => { this[key] = value; this.limit = this.plugin.initialCards(); this.refreshWindow(); };
    if (dailyFolder(this.app)) options.append(checkbox(doc, '日誌を含む', this.includeDaily, value => toggle('includeDaily', value)));
    if (scope) {
      options.append(checkbox(doc, '同じ名前のタグが付いたノートも', this.includeTagged, value => toggle('includeTagged', value)));
      options.append(checkbox(doc, 'リンクなしで名前を含むノートも', this.includeMentions, value => toggle('includeMentions', value)));
      const search = doc.createElement('input');
      search.type = 'search';
      search.className = 'palmwiki-scope-body-search';
      search.placeholder = 'この中を本文検索';
      search.setAttribute('aria-label', 'この中を本文検索');
      search.value = this.bodyQuery;
      search.addEventListener('input', event => { if (!event.isComposing) this.setBodyQuery(search.value); });
      search.addEventListener('compositionend', () => this.setBodyQuery(search.value));
      options.append(search);
    }
    if (options.firstElementChild) this.scopeBar.append(options);
    if (!scope) return;
    const head = doc.createElement('div');
    head.className = 'palmwiki-scope-head';
    const name = doc.createElement('span');
    name.className = 'palmwiki-scope-name';
    name.textContent = `「${noteTitle(scope)}」とつながるノート`;
    const favorite = favorites.includes(scope);
    const star = button(doc, favorite ? '★ お気に入り' : '☆ お気に入りに追加', () => plugin.toggleFavorite(scope), 'palmwiki-scope-star');
    star.setAttribute('aria-pressed', String(favorite));
    const clear = button(doc, '× 解除', () => plugin.setScope(null), 'palmwiki-scope-clear');
    head.append(name, star, clear);
    this.scopeBar.append(head);
  }

  goFirst() {
    this.limit = this.plugin.initialCards();
    this.restoreChecked = true;
    const leaf = this.ownerLeaf();
    if (leaf) this.plugin.homePositions.delete(leaf);
    this.parent.scrollTop = 0; this.lastScrollTop = 0;
    if (this.stale) this.refreshWindow(); else this.render();
  }

  requestMore() {
    if (!this.visible() || this.moreFrame !== null || this.limit >= this.files.length) return;
    this.moreFrame = this.root.ownerDocument.defaultView.requestAnimationFrame(() => {
      this.moreFrame = null;
      if (!this.visible()) return;
      this.limit = Math.min(MAX_CARDS, this.limit + CARD_STEP);
      this.render();
    });
  }

  render() {
    if (this.disposed) return;
    this.renderScopeBar();
    const shown = this.files.slice(0, this.limit);
    const wanted = new Set(shown.map(file => file.path));
    // Remember one visible card so an update above it does not jump the viewport.
    const top = this.parent.getBoundingClientRect().top;
    let anchor = null;
    let anchorTop = 0;
    if (this.parent.scrollTop > 0) {
      for (const card of this.cards.values()) {
        if (!wanted.has(card.path)) continue;
        const rect = card.el.getBoundingClientRect();
        if (rect.bottom > top) { anchor = card; anchorTop = rect.top; break; }
      }
    }
    for (const [path, card] of this.cards) {
      if (!wanted.has(path)) this.removeCard(card);
    }
    let cursor = this.grid.firstElementChild;
    for (const file of shown) {
      let card = this.cards.get(file.path);
      if (!card || card.key !== snapshotKey(file)) {
        if (card) {
          if (cursor === card.el) cursor = card.el.nextElementSibling;
          this.removeCard(card);
        }
        card = this.makeCard(file);
        this.cards.set(file.path, card);
        this.observer?.observe(card.el);
      }
      // Unchanged cards stay where they are. Adding 24 does not move/repaint all 300.
      if (card.el === cursor) cursor = cursor.nextElementSibling;
      else this.grid.insertBefore(card.el, cursor);
      if (card.near) this.updateImage(card);
    }
    if (anchor && this.cards.get(anchor.path) === anchor) {
      this.parent.scrollTop += anchor.el.getBoundingClientRect().top - anchorTop;
      this.lastScrollTop = this.parent.scrollTop;
    }
    this.updateStatus(shown.length);
    this.more.hidden = shown.length >= this.files.length;
    this.more.textContent = `続きの${Math.min(CARD_STEP, this.files.length - shown.length)}件を表示`;
    this.footer.setAttribute('aria-label', shown.length >= MAX_CARDS && this.total > MAX_CARDS ?
      'この一覧は300件までです。古いノートは検索またはBasesのフィルターをご利用ください。' : '一覧の続き');
    if (!this.endText) { this.endText = this.root.ownerDocument.createElement('span'); this.footer.append(this.endText); }
    this.endText.textContent = shown.length >= MAX_CARDS && this.total > MAX_CARDS ?
      '表示は300件までです。続きは検索またはフィルターで絞り込んでください。' : '';
    this.scheduleViewport();
  }

  updateStatus(shownCount) {
    const notes = [];
    const scope = this.plugin.scope ? this.plugin.currentScope() : null;
    let hasTaggedOnly = false;
    if (scope && this.includeTagged) {
      for (const path of scope.tagged) {
        if (!scope.members.has(path)) { hasTaggedOnly = true; break; }
      }
    }
    if (hasTaggedOnly) notes.push('同じ名前のタグが付いたノートを含む');
    const mentions = this.plugin.scope && this.includeMentions ? this.scans.mentions : null;
    if (mentions) notes.push(mentions.done ? `名前を含むノート${mentions.hits.size}件を含む` : `名前を含むノートを検索中 ${mentions.checked} / ${mentions.total}`);
    const body = this.plugin.scope && this.bodyQuery ? this.scans.body : null;
    if (body) notes.push(body.done ? `本文に「${this.bodyQuery}」を含むもの` : `本文を検索中 ${body.checked} / ${body.total}`);
    this.status.textContent = (this.total ? `${shownCount} / ${this.total}件` :
      this.plugin.scope ? 'つながるノートはありません' : 'ノートはありません') + (notes.length ? `（${notes.join('、')}）` : '');
  }

  scheduleViewport() {
    if (this.disposed || this.viewportFrame !== null) return;
    this.viewportFrame = this.root.ownerDocument.defaultView.requestAnimationFrame(() => {
      this.viewportFrame = null;
      const visible = this.visible();
      if (visible && this.stale) { this.refreshWindow(); return; } // it schedules this again
      const hadStaleImages = this.imagesStale;
      if (visible) this.imagesStale = false;
      if (!visible) {
        for (const card of this.cards.values()) this.setNear(card, false);
        return;
      }
      if (this.observer) {
        if (hadStaleImages) {
          for (const card of this.cards.values()) if (card.near) this.updateImage(card);
        }
        return;
      }
      const bounds = this.parent.getBoundingClientRect();
      for (const card of this.cards.values()) {
        const rect = card.el.getBoundingClientRect();
        const near = rect.bottom >= bounds.top - 160 && rect.top <= bounds.bottom + 160;
        const wasNear = card.near;
        this.setNear(card, near);
        if (hadStaleImages && near && wasNear) this.updateImage(card);
      }
    });
  }

  setNear(card, near) {
    if (this.disposed || this.cards.get(card.path) !== card || card.near === near) return;
    card.near = near;
    if (near) { this.queuePreview(card); this.updateImage(card); }
    else { this.imageQueue.delete(card.path); this.releaseImage(card); }
  }

  makeCard(file) {
    const doc = this.root.ownerDocument;
    const el = doc.createElement('a');
    el.className = 'palmwiki-lite-card internal-link';
    el.href = '#';
    el.dataset.path = file.path;
    el.setAttribute('aria-label', file.basename);
    el.title = file.path;
    const title = doc.createElement('div'); title.className = 'palmwiki-lite-title'; title.textContent = file.basename;
    const media = doc.createElement('div'); media.className = 'palmwiki-lite-media'; media.hidden = true;
    const preview = doc.createElement('div'); preview.className = 'palmwiki-lite-preview';
    const cached = this.plugin.previews.get(file);
    preview.textContent = cached === undefined ? '…' : cached || '本文プレビューなし';
    el.append(title, media, preview);
    let press = null, pressTimer = null, suppressClick = false;
    const cancelPress = () => {
      clearTimeout(pressTimer); pressTimer = null; press = null;
      if (this.activePressCancel === cancelPress) this.activePressCancel = null;
    };
    const touchInput = event => event.pointerType === 'touch' || event.pointerType === 'pen' ||
      !doc.defaultView?.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches;
    const open = event => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      event.preventDefault();
      if (suppressClick) { event.stopPropagation?.(); return; }
      if (this.disposed) return;
      // Opening a note (even in another tab, where this view stays) puts the card popups away.
      this.plugin.cardPopover?.close();
      this.rememberPosition(); // for coming back
      if (this.positionTimer !== null) { clearTimeout(this.positionTimer); this.positionTimer = null; }
      const current = this.app.vault.getAbstractFileByPath(file.path);
      if (!(current instanceof TFile)) { new Notice('このノートは移動または削除されました。'); return; }
      const mode = Keymap.isModEvent(event);
      if (mode) {
        void this.app.workspace.openLinkText(file.path, '', mode).catch(() => new Notice('ノートを開けませんでした。'));
        return;
      }
      let owner = null;
      this.app.workspace.iterateAllLeaves(leaf => { if (leaf.view.containerEl.contains(this.root)) owner = leaf; });
      const target = !owner || owner.getViewState().pinned ? this.app.workspace.getLeaf('tab') : owner;
      void target.openFile(current, { active: true }).catch(() => new Notice('ノートを開けませんでした。'));
    };
    el.addEventListener('click', open); el.addEventListener('auxclick', open);
    el.addEventListener('pointerdown', event => {
      cancelPress(); suppressClick = false;
      if (this.disposed || !touchInput(event) || event.isPrimary === false || event.button > 0) return;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY };
      this.activePressCancel = cancelPress;
      pressTimer = setTimeout(() => {
        cancelPress();
        if (this.disposed || !el.isConnected) return;
        suppressClick = true;
        this.plugin.cardPopover?.close();
        this.touchPreview?.close();
        this.touchPreview = new TouchCardPreview(this.app, file, event => {
          suppressClick = false;
          open(event);
        });
        this.touchPreview.open();
      }, 500);
    });
    el.addEventListener('pointermove', event => {
      if (press && (event.pointerId !== press.id || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10)) cancelPress();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(type, cancelPress);
    el.addEventListener('contextmenu', event => { if (touchInput(event)) event.preventDefault(); });
    const disposePress = () => { cancelPress(); };
    // Cmd+hover shows the light popup (CardPopover); with it off, only announces the hover and
    // Obsidian decides whether to preview (e.g. Cmd held).
    const hover = { el, file, view: this };
    el.addEventListener('mouseover', event => {
      if (this.disposed) return;
      // Touch screens synthesize mouseover on tap. As in 2hop-links-plus, keep mouse-only
      // previews out of that path so tapping a card can open its note directly.
      if (!doc.defaultView?.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches) return;
      if (this.plugin.settings.cardPopover && this.plugin.cardPopover) { this.plugin.cardPopover.enter(hover, event); return; }
      this.app.workspace.trigger('hover-link', { event, source: HOVER_SOURCE, hoverParent: this, targetEl: el, linktext: file.path, sourcePath: '' });
    });
    el.addEventListener('mouseleave', () => this.plugin.cardPopover?.leave(hover));
    return { el, preview, media, file, disposePress, path: file.path, key: snapshotKey(file),
      near: false, reading: false, textReady: cached !== undefined, imageKey: null, imagePath: null,
      img: null, finishImage: null, badImage: null };
  }

  queuePreview(card) {
    if (card.textReady || card.reading || !this.visible()) return;
    if (card.file.stat.size > MAX_PREVIEW_BYTES) {
      card.preview.textContent = '大きなノート：開いて読む'; card.textReady = true; return;
    }
    card.reading = true;
    void this.plugin.previews.read(card.file, () => !this.disposed && this.visible() && card.near &&
      this.cards.get(card.path) === card).then(text => {
      card.reading = false;
      if (this.disposed || this.cards.get(card.path) !== card) return;
      if (text !== null) { card.preview.textContent = text || '本文プレビューなし'; card.textReady = true; }
      // Cancelled/offscreen reads remain retryable when the card comes back.
    });
  }

  updateImage(card) {
    if (!card.near || !this.visible()) return;
    const image = this.plugin.settings.showImages ? firstImage(this.app, card.file) : null;
    const key = image ? snapshotKey(image) : null;
    if (key !== card.imageKey) {
      this.releaseImage(card);
      this.imageQueue.delete(card.path);
      card.imageKey = key; card.imagePath = image?.path || null; card.badImage = null;
    }
    card.media.hidden = !image || card.badImage === key;
    if (!image || card.img || card.badImage === key) return;
    this.imageQueue.set(card.path, { card, image, key });
    this.scheduleImages();
  }

  // One note's embeds changed (notePath), or every card (the image setting).
  refreshImages(notePath, attachmentPath, oldPath) {
    if (this.disposed) return;
    if (attachmentPath) { this.refreshAttachments(new Set([attachmentPath, oldPath].filter(Boolean))); return; }
    if (notePath) { const card = this.cards.get(notePath); if (card?.near) this.updateImage(card); return; }
    for (const card of this.cards.values()) if (card.near) this.updateImage(card);
  }

  // Attachments were added, changed, renamed or removed: only cards showing one of them, or whose
  // embeds name one of them, look for their first image again. A hidden Home waits until it shows
  // (its cards look again when they come into view).
  refreshAttachments(paths) {
    if (this.disposed || !paths.size) return;
    if (!this.visible()) { this.imagesStale = true; return; }
    const names = attachmentNames(paths);
    for (const card of this.cards.values()) {
      if (!card.near) continue;
      if ((card.imagePath && paths.has(card.imagePath)) || embedsMayUse(this.app.metadataCache.getFileCache(card.file)?.embeds, names)) this.updateImage(card);
    }
  }

  scheduleImages() {
    if (this.disposed || this.imageTimer !== null || !this.imageQueue.size) return;
    this.imageTimer = setTimeout(() => { this.imageTimer = null; this.drainImages(); }, 32);
  }

  drainImages() {
    while (this.visible() && this.activeImages.size < 2 && this.imageQueue.size) {
      const [path, job] = this.imageQueue.entries().next().value;
      this.imageQueue.delete(path);
      const { card, image, key } = job;
      if (!card.near || this.cards.get(path) !== card || card.imageKey !== key || card.img) continue;
      const current = this.app.vault.getAbstractFileByPath(image.path);
      if (!(current instanceof TFile) || snapshotKey(current) !== key) continue;
      const img = this.root.ownerDocument.createElement('img');
      img.alt = ''; img.decoding = 'async'; img.loading = 'eager';
      img.setAttribute('aria-hidden', 'true');
      this.activeImages.add(card); card.img = img;
      let finished = false;
      let timeout = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (timeout !== null) clearTimeout(timeout);
        this.activeImages.delete(card);
        img.removeEventListener('load', loaded); img.removeEventListener('error', failed);
        card.finishImage = null; this.scheduleImages();
      };
      const loaded = () => { finish(); };
      const failed = () => {
        finish();
        if (card.img === img) { card.badImage = key; this.releaseImage(card); card.media.hidden = true; }
      };
      card.finishImage = finish;
      img.addEventListener('load', loaded); img.addEventListener('error', failed);
      card.media.append(img);
      timeout = setTimeout(failed, 8000);
      try {
        const resource = this.app.vault.getResourcePath(current);
        // Same file version reuses the browser cache; changed image bytes get a new URL.
        img.src = resource + (resource.includes('?') ? '&' : '?') +
          'palmwiki=' + current.stat.mtime + '-' + current.stat.size;
      } catch { failed(); }
    }
  }

  releaseImage(card) {
    card.finishImage?.();
    if (card.img) { card.img.removeAttribute('src'); card.img.remove(); card.img = null; }
  }

  removeCard(card) {
    card.disposePress?.();
    this.observer?.unobserve(card.el);
    this.imageQueue.delete(card.path); this.releaseImage(card);
    card.el.remove(); this.cards.delete(card.path);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const win = this.root.ownerDocument.defaultView;
    for (const frame of [this.renderFrame, this.viewportFrame, this.moreFrame]) if (frame !== null) win?.cancelAnimationFrame(frame);
    if (this.imageTimer !== null) clearTimeout(this.imageTimer);
    if (this.queryTimer !== null) clearTimeout(this.queryTimer);
    if (this.positionTimer !== null) clearTimeout(this.positionTimer);
    this.scans = { mentions: null, body: null };
    this.observer?.disconnect();
    this.resizeObserver?.disconnect();
    this.imageQueue.clear();
    for (const card of this.cards.values()) { card.disposePress?.(); this.releaseImage(card); }
    this.touchPreview?.close();
    this.cards.clear(); this.files = [];
    this.plugin.cardPopover?.forget(this);
    this.root.remove(); this.plugin.cardViews.delete(this);
    if (!this.plugin.cardViews.size && !this.plugin.cardPopover?.stack.length) this.plugin.cardPopover?.unlisten();
  }
}

const NO_STATUS = '\u0000none';

class ScopePicker extends (FuzzySuggestModal || class {}) {
  constructor(app, plugin, choose) {
    super(app);
    this.plugin = plugin;
    this.choose = choose;
    this.items = null;
    this.showDone = false; // Completed Projects/Areas are hidden unless asked for.
    this.status = '';
    this.setPlaceholder?.('プロジェクト・エリアを検索（名前・別名）');
  }

  onOpen() {
    super.onOpen?.();
    const doc = this.modalEl?.ownerDocument;
    if (!doc) return;
    const row = doc.createElement('div');
    row.className = 'palmwiki-scope-filters';
    const done = checkbox(doc, '完了も表示', this.showDone, value => { this.showDone = value; this.refresh(); });
    const select = doc.createElement('select');
    select.className = 'dropdown';
    select.setAttribute('aria-label', '状態で絞り込む');
    const statuses = [...new Set(this.allItems().map(item => item.status).filter(Boolean))].sort();
    for (const [value, label] of [['', '状態: すべて'], ...statuses.map(v => [v, `状態: ${STATUS_LABELS[v.toLowerCase()] || v}`]), [NO_STATUS, '状態: 未設定']]) {
      const option = doc.createElement('option'); option.value = value; option.textContent = label; select.append(option);
    }
    select.addEventListener('change', () => { this.status = select.value; this.refresh(); });
    row.append(done, select);
    const input = this.inputEl?.closest?.('.prompt-input-container') || this.inputEl;
    if (input?.after) input.after(row); else this.modalEl.prepend(row);
  }

  refresh() {
    this.inputEl?.dispatchEvent(new (this.inputEl.ownerDocument.defaultView?.Event || Event)('input'));
  }

  allItems() {
    if (this.items) return this.items;
    const favorites = this.plugin.settings.favoriteScopes;
    const rank = item => favorites.includes(item.path) ? 0 : DONE_STATUSES.has(item.status.toLowerCase()) ? 2 : 1;
    const kinds = Object.keys(SCOPE_KINDS);
    this.items = listScopes(this.app).sort((a, b) => rank(a) - rank(b) ||
      (rank(a) === 0 ? favorites.indexOf(a.path) - favorites.indexOf(b.path) : 0) ||
      kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.title.localeCompare(b.title, 'ja'));
    return this.items;
  }

  getItems() {
    const wanted = item => this.status === NO_STATUS ? !item.status
      : this.status ? item.status === this.status
      : this.showDone || !DONE_STATUSES.has(item.status.toLowerCase());
    return [{ all: true, path: null, title: 'すべてのノート', kind: '', status: '', aliases: [] }, ...this.allItems().filter(wanted)];
  }

  getItemText(item) {
    return [item.title, ...item.aliases].join(' ');
  }

  renderSuggestion(match, el) {
    const item = match.item || match;
    const doc = el.ownerDocument;
    const title = doc.createElement('div');
    title.className = 'palmwiki-scope-suggestion-title';
    title.textContent = (item.path && this.plugin.settings.favoriteScopes.includes(item.path) ? '★ ' : '') + item.title;
    el.append(title);
    if (item.all) return;
    const meta = doc.createElement('small');
    meta.className = 'palmwiki-scope-suggestion-meta';
    meta.textContent = [SCOPE_KINDS[item.kind], STATUS_LABELS[item.status.toLowerCase()] || item.status,
      item.aliases.length ? `別名: ${item.aliases.join('、')}` : ''].filter(Boolean).join(' · ');
    el.append(meta);
  }

  onChooseItem(item) {
    this.choose(item.all ? null : item.path);
  }
}

// 2hop-links-plus copies this into src/notePreview.ts / src/relatedPopover.tsx; tell its session when it changes.
// The search preview shows the body without frontmatter, up to PREVIEW_CHARS characters.
function previewMarkdown(body) {
  let text = String(body).replace(/^\uFEFF/, '');
  if (/^---\r?\n/.test(text)) {
    const end = text.slice(4).search(/\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/);
    if (end >= 0) text = text.slice(4 + end).replace(/^\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/, '');
  }
  return text.length > PREVIEW_CHARS ? { text: text.slice(0, PREVIEW_CHARS), cut: true } : { text, cut: false };
}

function normalizeHeading(text) {
  return String(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

// The line holding a link: within its paragraph, list item or table cell, only the part between line
// breaks (<br>, a newline in the text, a nested list or the list bullet), wrapped in a span.
// Headings are taken whole. As in 2hop-links-plus (notePreview.ts lineAround()).
function lineAround(link) {
  const block = link.closest('li, td, th, h1, h2, h3, h4, h5, h6, p');
  if (!block) return link;
  if (/^H\d$/.test(block.tagName)) return block;
  const isBoundary = node => node.nodeName === 'BR' || node.nodeName === 'UL' || node.nodeName === 'OL'
    || !!node.classList?.contains('list-bullet') || !!node.classList?.contains('list-collapse-indicator');
  let child = link;
  while (child.parentNode && child.parentNode !== block) child = child.parentNode;
  let first = child;
  for (;;) {
    const prev = first.previousSibling;
    if (!prev || isBoundary(prev)) break;
    if (prev.nodeType === 3 && prev.textContent.includes('\n')) {
      const at = prev.textContent.lastIndexOf('\n') + 1;
      first = at < prev.length ? prev.splitText(at) : prev.nextSibling || first;
      break;
    }
    first = prev;
  }
  let last = child;
  for (;;) {
    const next = last.nextSibling;
    if (!next || isBoundary(next)) break;
    if (next.nodeType === 3 && next.textContent.includes('\n')) {
      const at = next.textContent.indexOf('\n');
      if (at > 0) { next.splitText(at); last = next; }
      break;
    }
    last = next;
  }
  const line = block.ownerDocument.createElement('span');
  block.insertBefore(line, first);
  let node = first;
  while (node) {
    const following = node === last ? null : node.nextSibling;
    line.appendChild(node);
    node = following;
  }
  return line;
}

// 2hop-links-plus copies this into src/notePreview.ts / src/relatedPopover.tsx; tell its session when it changes.
// Renders a note into `el` with Obsidian's Markdown renderer: the title, then the body without
// frontmatter (up to PREVIEW_CHARS). Read-only and light: no editor, no view, so it switches fast.
// Shared by the search panes and the Home card popover; the newest show() wins.
// `select()`-style input: { file } shows a note, { hint } shows a short line instead.
class NotePreview {
  constructor(app, el, options = {}) {
    this.app = app;
    this.el = el;
    this.terms = options.terms || (() => []);
    this.onLink = options.onLink || null;
    this.token = 0;
    this.component = null;
    this.file = null;
    el.addEventListener('click', event => {
      const link = event.target?.closest?.('a.internal-link');
      if (!link || !this.onLink) return;
      event.preventDefault();
      this.onLink(link.dataset.href || link.getAttribute('href') || '', this.file?.path || '', event);
    });
  }

  clear() {
    this.component?.unload();
    this.component = null;
    while (this.el.firstChild) this.el.firstChild.remove();
  }

  async show(selected) {
    const token = ++this.token;
    const doc = this.el.ownerDocument;
    if (!selected.file) {
      this.clear();
      this.file = null;
      if (selected.hint) {
        const hint = doc.createElement('div');
        hint.className = 'palmwiki-search-preview-hint';
        hint.textContent = selected.hint;
        this.el.append(hint);
      }
      return;
    }
    let body = null;
    try { body = await this.app.vault.cachedRead(selected.file); } catch { body = null; }
    if (token !== this.token) return;
    this.clear();
    this.file = selected.file;
    const title = doc.createElement('div');
    title.className = 'palmwiki-search-preview-title';
    title.textContent = selected.file.basename;
    title.title = selected.file.basename;
    const content = doc.createElement('div');
    content.className = 'palmwiki-search-preview-body';
    this.el.append(title, content);
    this.el.scrollTop = 0;
    if (body === null) { content.textContent = '読み込めませんでした。'; return; }
    const { text, cut } = previewMarkdown(body);
    const component = new Component();
    component.load();
    this.component = component;
    try {
      await MarkdownRenderer.render(this.app, text, content, selected.file.path, component);
    } catch {
      content.textContent = text;
    }
    if (token !== this.token) return;
    if (cut) {
      const more = doc.createElement('div');
      more.className = 'palmwiki-search-preview-hint';
      more.textContent = '（長いノートのため途中まで表示しています）';
      this.el.append(more);
    }
    this.markTerms(content);
    if (selected.focus) this.reveal(content, selected.file, selected.focus);
  }

  // Scrolls to and highlights the linked heading, or else the first line with a link to one of the
  // focus notes (`{ heading, linkTargets: [path] }`). Only the rendered links are examined.
  // As in 2hop-links-plus (notePreview.ts reveal()).
  reveal(content, file, focus) {
    let target = null;
    if (focus.heading) {
      const wanted = normalizeHeading(focus.heading);
      target = [...content.querySelectorAll('h1, h2, h3, h4, h5, h6')].find(h => normalizeHeading(h.textContent || '') === wanted) || null;
    }
    if (!target && focus.linkTargets?.length) {
      const targets = new Set(focus.linkTargets);
      for (const link of content.querySelectorAll('a.internal-link')) {
        const href = (link.dataset.href || link.getAttribute('href') || '').split('#')[0].split('|')[0];
        const dest = href ? this.app.metadataCache.getFirstLinkpathDest(href, file.path) : null;
        if (dest && targets.has(dest.path)) { target = lineAround(link); break; }
      }
    }
    if (!target) return;
    target.classList.add('palmwiki-preview-focus');
    // Keep the highlighted part about a third of the way down the preview.
    const box = this.el.getBoundingClientRect();
    const at = target.getBoundingClientRect();
    this.el.scrollTop = Math.max(0, this.el.scrollTop + at.top - box.top - this.el.clientHeight / 3);
  }

  // Marks the query words in the rendered preview (hiragana/katakana and width folded, as the search
  // does) and scrolls to the first one.
  markTerms(content) {
    const rawTerms = this.terms().filter(term => String(term).trim().length > 0);
    const terms = [...new Set(rawTerms.map(normalizeSearch).map(term => term.trim()).filter(Boolean))];
    const doc = content.ownerDocument;
    if (!terms.length || typeof doc.createTreeWalker !== 'function') return;
    const walker = doc.createTreeWalker(content, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    while (walker.nextNode() && nodes.length < 2000) nodes.push(walker.currentNode);
    let first = null;
    let marks = 0;
    for (const node of nodes) {
      const ranges = matchRanges(node.nodeValue, rawTerms, terms);
      // From the end, so earlier offsets stay valid while splitting.
      for (let r = ranges.length - 1; r >= 0; r--) {
        const [at, end] = ranges[r];
        const hit = node.splitText(at);
        hit.splitText(end - at);
        const mark = doc.createElement('mark');
        mark.className = 'palmwiki-search-preview-match';
        hit.replaceWith(mark);
        mark.append(hit);
        if (r === 0 && !first) first = mark;
        marks++;
      }
      if (marks >= 200) break;
    }
    if (first) this.el.scrollTop = Math.max(0, first.offsetTop - this.el.clientHeight / 3);
  }

  dispose() {
    this.token++;
    this.component?.unload();
    this.component = null;
    this.el.remove();
  }
}

// Touch previews use Obsidian's modal for focus, dismissal and mobile safe-area placement.
class TouchCardPreview extends Modal {
  constructor(app, file, openNote) { super(app); this.file = file; this.openNote = openNote; }

  onOpen() {
    this.modalEl.classList.add('palmwiki-touch-preview-modal');
    this.setTitle('ノートのプレビュー');
    const doc = this.contentEl.ownerDocument;
    const actions = doc.createElement('div'); actions.className = 'palmwiki-touch-preview-actions';
    const open = doc.createElement('button'); open.textContent = 'ノートを開く';
    const close = doc.createElement('button'); close.textContent = '閉じる';
    open.addEventListener('click', event => { this.close(); this.openNote(event); });
    close.addEventListener('click', () => this.close());
    actions.append(open, close);
    const body = doc.createElement('div'); body.className = 'palmwiki-touch-preview-body';
    this.contentEl.append(actions, body);
    this.preview = new NotePreview(this.app, body, { onLink: (link, source, event) => {
      this.close();
      void this.app.workspace.openLinkText(link, source, Keymap.isModEvent(event)).catch(() => new Notice('ノートを開けませんでした。'));
    } });
    void this.preview.show({ file: this.file });
  }

  onClose() { this.preview?.dispose(); this.preview = null; }
}

// A pane beside a result list that shows the selected row's note (a NotePreview).
// Shared by the unified search and the body search. `select()` returns { file } for a note
// row, { hint } for anything else; `terms()` gives words to mark and scroll to.
class NotePreviewPane {
  constructor(app, modalEl, resultEl, select, options = {}) {
    this.app = app;
    this.modalEl = modalEl;
    this.resultEl = resultEl;
    this.select = select;
    this.key = undefined;
    this.timer = null;
    this.waitTimer = null;
    this.waits = 0;
    const doc = modalEl.ownerDocument;
    modalEl.classList?.add('palmwiki-search-modal');
    this.el = doc.createElement('div');
    this.el.className = 'palmwiki-search-preview markdown-rendered';
    this.preview = new NotePreview(app, this.el, options);
    modalEl.append(this.el);
    // Obsidian handles the arrow keys itself, so the selection is watched instead.
    const Observer = doc.defaultView?.MutationObserver;
    if (Observer && resultEl) {
      this.observer = new Observer(() => this.follow());
      this.observer.observe(resultEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    }
  }

  get file() { return this.preview.file; }

  follow() {
    if (this.el.offsetParent === null) {
      // Not laid out yet (a screen that is still opening) or hidden on a narrow screen: look again shortly.
      if (this.waits++ < 20) {
        if (this.waitTimer !== null) clearTimeout(this.waitTimer);
        this.waitTimer = setTimeout(() => { this.waitTimer = null; this.follow(); }, 50);
      }
      return;
    }
    this.waits = 0;
    const selected = this.select() || {};
    const key = selected.file ? 'file:' + selected.file.path : 'hint:' + (selected.hint || '');
    if (key === this.key) return;
    this.key = key;
    if (this.timer !== null) clearTimeout(this.timer);
    // A short pause lets fast moves settle on one row before reading a note.
    this.timer = setTimeout(() => { this.timer = null; void this.preview.show(selected); }, 60);
  }

  dispose() {
    this.observer?.disconnect();
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.waitTimer !== null) clearTimeout(this.waitTimer);
    this.timer = null;
    this.waitTimer = null;
    this.preview.dispose();
    this.modalEl.classList?.remove('palmwiki-search-modal');
  }
}

// Hover-only popups open after the pointer rests this long on a card or link, and not right after typing.
const HOVER_REST_MS = 300;
const TYPING_PAUSE_MS = 1000;

// How long to wait before opening a popup for the pointed-at card or link, or null to not open.
// Cmd/Ctrl opens quickly in both modes. Hover-only opens when the pointer rests (each move restarts
// the wait), never while a mouse button is down (dragging, selecting) or just after typing.
// As in 2hop-links-plus (relatedPopover.tsx hoverOpenDelay()).
function hoverOpenDelay({ trigger, isMod, buttons, msSinceTyping }) {
  if (isMod) return 60;
  if (trigger !== 'hover') return null;
  if (buttons !== 0) return null;
  if (msSinceTyping < TYPING_PAUSE_MS) return null;
  return HOVER_REST_MS;
}

// Whether the linked cards go below the preview. Auto keeps the preview next to the pointer and the
// cards on the far side. As in 2hop-links-plus (cardsBelowPreview()).
function cardsBelowPreview(position, above) {
  if (position === 'below') return true;
  if (position === 'auto') return !above;
  return false;
}

// 2hop-links-plus copies this into src/notePreview.ts / src/relatedPopover.tsx; tell its session when it changes.
// Light popups for Home cards: a row of the note's linked cards above the same NotePreview, 520×440
// in all. Cmd+hover on a card opens one off the card's corner; while one is open, moving to another
// card switches to that card. Cmd+hover on a link or a row card inside a popup opens the next popup
// for that note, and so on (a stack, closed together); it scrolls to the line linking back.
// Clicking inside a preview (not on a link, not after selecting text) hands over to Obsidian's page
// preview — Hover Editor when installed — through the standard hover-link event, for editing.
// As in 2hop-links-plus (relatedPopover.tsx), whose cards are ordered by relevance; here the row is
// just the note's links and backlinks, newest first (no ranking of our own). Settings: how popups open
// (Cmd/Ctrl + hover, or hover only) and where the row sits (above, below, auto), as in 2hop-links-plus.
class CardPopover {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.stack = []; // [{ el, preview, previewEl, file, anchor, view }], the card's popup first
    this.hovered = null; // the Home card under the pointer: { el, file, view }
    this.hoveredTarget = null; // a link or row card under the pointer inside a popup: { el, level, file, heading }
    this.openTimer = null;
    this.closeTimer = null;
    this.scoped = false;
    this.childClose = null; // { entry, timer }: closing the popups above a popup the pointer went back to
    this.lastTypedAt = 0;
    this.lastButtons = 0;
    this.lastScreenX = null;
    this.lastScreenY = null;
    this.onKey = event => {
      if (event.key !== 'Meta' && event.key !== 'Control') {
        // Typing (not a modifier alone) holds hover-only popups back for a moment.
        if (!['Shift', 'Alt'].includes(event.key)) { this.lastTypedAt = Date.now(); this.cancelOpen(); }
        return;
      }
      if (this.hoveredTarget) this.scheduleTarget(this.hoveredTarget);
      else if (this.hovered && this.card?.anchor !== this.hovered.el) this.schedule(() => this.openCard(this.hovered), 60);
    };
    // Hover-only: only real pointer movement counts, so content scrolling under a still pointer,
    // or a card appearing under it, opens nothing. Chromium also sends mousemove without any
    // movement when the content under the pointer scrolls or moves (a popup scrolling to its
    // highlighted line); those are skipped by the unchanged screen position, for opening and for
    // closing popups above alike. As in 2hop-links-plus (relatedPopover.tsx onPointerMove()).
    this.onMove = event => {
      if (!this.hovered && !this.hoveredTarget && !this.stack.length) return;
      if (event.screenX === this.lastScreenX && event.screenY === this.lastScreenY) return;
      this.lastScreenX = event.screenX;
      this.lastScreenY = event.screenY;
      this.lastButtons = event.buttons || 0;
      this.trackReturnToParent(event.target);
      if (this.trigger !== 'hover') return;
      const node = event.target;
      const inside = this.hoveredTarget;
      let open;
      let still;
      if (inside && inside.el.contains?.(node)) {
        if (!inside.file || this.stack[inside.level + 1]?.anchor === inside.el) return;
        open = () => this.openTarget(inside);
        still = () => this.hoveredTarget === inside;
      } else if (this.hovered && this.hovered.el.contains?.(node)) {
        const card = this.hovered;
        if (this.card?.anchor === card.el) return;
        open = () => this.openCard(card);
        still = () => this.hovered === card;
      } else {
        return;
      }
      const delay = hoverOpenDelay({ trigger: this.trigger, isMod: Keymap.isModifier(event, 'Mod'), buttons: this.lastButtons, msSinceTyping: Date.now() - this.lastTypedAt });
      if (delay === null) { this.cancelOpen(); return; }
      this.schedule(() => {
        if (still() && this.lastButtons === 0 && Date.now() - this.lastTypedAt >= TYPING_PAUSE_MS) open();
      }, delay);
    };
    // Obsidian takes Escape before page listeners, so the popups hold a key scope while open.
    this.scope = typeof Scope === 'function' ? new Scope(this.app.scope) : null;
    this.scope?.register([], 'Escape', () => { this.close(); return false; });
  }

  get card() { return this.stack[0] || null; }

  // Back on a lower popup, away from the link or card that opened the popup above it: close the
  // popups above after a short pause, so crossing the lower popup on the way up does not close them.
  // Only the popup seen at scheduling is closed, not a new one opened meanwhile from another link.
  // As in 2hop-links-plus (relatedPopover.tsx trackReturnToParent()).
  trackReturnToParent(node) {
    if (this.stack.length < 2 || !node) { this.cancelChildClose(); return; }
    let level = -1;
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].el.contains?.(node)) { level = i; break; }
    }
    const child = this.stack[level + 1];
    if (level < 0 || !child || child.anchor.contains?.(node)) { this.cancelChildClose(); return; }
    if (this.childClose?.entry === child) return;
    this.cancelChildClose();
    const timer = setTimeout(() => {
      this.childClose = null;
      if (this.stack[level + 1] === child) this.closeFrom(level + 1);
    }, 250);
    this.childClose = { entry: child, timer };
  }

  cancelChildClose() {
    if (this.childClose) { clearTimeout(this.childClose.timer); this.childClose = null; }
  }

  get trigger() { return this.plugin.settings.popupTrigger === 'hover' ? 'hover' : 'mod'; }

  // Called by a Home card on mouseover / mouseleave.
  enter(card, event) {
    this.hovered = card;
    this.cancelClose();
    this.listen(card.el.ownerDocument);
    if (this.card?.anchor === card.el) return;
    // Cmd opens; once a popup is open, pointing at another card is enough (a little slower,
    // so that crossing a card on the way to the popup does not switch it).
    // Hover-only waits for the pointer to rest instead (onMove).
    if (Keymap.isModifier(event, 'Mod')) this.schedule(() => this.openCard(card), 60);
    else if (this.trigger === 'mod' && this.stack.length) this.schedule(() => this.openCard(card), 150);
  }

  leave(card) {
    if (this.hovered === card) this.hovered = null;
    this.cancelOpen();
    if (this.stack.length) this.scheduleClose();
  }

  listen(doc) {
    if (this.keyDoc === doc) return;
    this.unlisten();
    this.keyDoc = doc;
    doc.addEventListener('keydown', this.onKey, true);
    doc.addEventListener('mousemove', this.onMove, { capture: true, passive: true });
  }

  unlisten() {
    if (!this.keyDoc) return;
    this.keyDoc.removeEventListener('keydown', this.onKey, true);
    this.keyDoc.removeEventListener('mousemove', this.onMove, true);
    this.keyDoc = null;
  }

  schedule(fn, delay) {
    this.cancelOpen();
    this.openTimer = setTimeout(() => { this.openTimer = null; fn(); }, delay);
  }

  cancelOpen() {
    if (this.openTimer !== null) { clearTimeout(this.openTimer); this.openTimer = null; }
  }

  openCard(card) {
    if (this.plugin.disposed || card.view.disposed || !card.el.isConnected) return;
    this.open(0, card.el, card.file, card.view, true, null);
  }

  // The next popup, for a link or row card in the popup at `level`: it scrolls to the line that
  // links back to that popup's note (or the link's heading).
  scheduleTarget(target) {
    if (!target.file || this.stack[target.level + 1]?.anchor === target.el) return;
    this.schedule(() => this.openTarget(target), 60);
  }

  openTarget({ el, level, file, heading }) {
    const from = this.stack[level];
    if (!from || !file || !el.isConnected) return;
    const beside = el.classList?.contains('palmwiki-popover-card');
    this.open(level + 1, el, file, from.view, beside, { heading, linkTargets: [from.file.path] });
  }

  linkTarget(a, level) {
    const href = a.dataset?.href || a.getAttribute?.('href') || '';
    const path = href.split('#')[0].split('|')[0];
    const file = path ? this.app.metadataCache.getFirstLinkpathDest(path, this.stack[level]?.file.path || '') : null;
    if (!(file instanceof TFile) || file.extension !== 'md') return null;
    // The innermost heading of "Note#A#B"; block links ("#^id") have none.
    const heading = (href.split('|')[0].split('#').slice(1).pop() || '').replace(/^\^.*/, '');
    return { file, heading: heading || undefined };
  }

  // The note's links and backlinks (Markdown notes only), newest first.
  related(file, limit = 10) {
    const resolved = this.app.metadataCache.resolvedLinks || {};
    const paths = new Set();
    const direct = resolved[file.path];
    if (direct) {
      const targets = Object.keys(direct);
      for (let i = 0; i < targets.length; i++) paths.add(targets[i]);
    }
    const backlinks = typeof this.plugin?.backlinks === 'function' ? this.plugin.backlinks() : null;
    if (backlinks) {
      const incoming = backlinks.get(file.path);
      if (incoming) for (let i = 0; i < incoming.length; i++) paths.add(incoming[i]);
    } else {
      const sources = Object.keys(resolved);
      for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        const targets = resolved[source];
        if (targets && targets[file.path]) paths.add(source);
      }
    }
    paths.delete(file.path);
    const files = [];
    for (const path of paths) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile && f.extension === 'md') files.push(f);
    }
    files.sort((a, b) => b.stat.mtime - a.stat.mtime);
    return files.slice(0, limit);
  }

  open(level, anchor, file, view, beside, focus) {
    this.cancelChildClose();
    this.closeFrom(level);
    const doc = anchor.ownerDocument;
    this.listen(doc);
    const el = doc.createElement('div');
    el.className = 'palmwiki-card-popover';
    const cardsEl = doc.createElement('div');
    cardsEl.className = 'palmwiki-popover-cards';
    const previewEl = doc.createElement('div');
    previewEl.className = 'palmwiki-card-popover-preview markdown-rendered';
    el.append(cardsEl, previewEl);
    const entry = { el, previewEl, file, anchor, view, preview: null };
    entry.preview = new NotePreview(this.app, previewEl, {
      onLink: (link, source, event) => {
        this.close();
        void this.app.workspace.openLinkText(link, source, Keymap.isModEvent(event));
      },
    });
    el.addEventListener('mouseenter', () => this.cancelClose());
    el.addEventListener('mouseleave', () => this.scheduleClose());
    // Captured and kept from the rendered links: otherwise Obsidian's own page preview (Hover Editor)
    // also opens on Cmd over a link here. A link's or row card's next popup is this one's job.
    el.addEventListener('mouseover', event => {
      const a = event.target?.closest?.('a.internal-link');
      const card = a ? null : event.target?.closest?.('.palmwiki-popover-card');
      if (!a && !card) { if (this.hoveredTarget?.level === level) this.hoveredTarget = null; return; }
      if (a) event.stopPropagation?.();
      const found = a ? this.linkTarget(a, level) : { file: card.palmwikiFile };
      this.hoveredTarget = { el: a || card, level, file: found?.file || null, heading: found?.heading };
      if (Keymap.isModifier(event, 'Mod')) this.scheduleTarget(this.hoveredTarget);
    }, true);
    previewEl.addEventListener('click', event => {
      if (event.defaultPrevented || event.target?.closest?.('a')) return;
      if (doc.defaultView?.getSelection?.()?.toString()) return; // selecting text to copy
      this.edit(entry, event);
    });
    if (!this.scoped && this.scope) { this.app.keymap?.pushScope(this.scope); this.scoped = true; }
    this.stack.push(entry);
    doc.body.append(el);
    const above = this.place(el, anchor, beside);
    el.classList?.toggle('is-cards-below', cardsBelowPreview(this.plugin.settings.popupCardsPosition, above));
    this.renderCards(entry, cardsEl);
    void entry.preview.show({ file, focus: focus || undefined });
  }

  renderCards(entry, cardsEl) {
    const files = this.related(entry.file);
    if (!files.length) { cardsEl.hidden = true; return; }
    const doc = cardsEl.ownerDocument;
    for (const file of files) {
      const card = doc.createElement('div');
      card.className = 'palmwiki-popover-card';
      card.palmwikiFile = file;
      card.title = file.path;
      const title = doc.createElement('div');
      title.className = 'palmwiki-popover-card-title';
      title.textContent = file.basename;
      const text = doc.createElement('div');
      text.className = 'palmwiki-popover-card-text';
      const cached = this.plugin.previews.get(file);
      text.textContent = cached === undefined ? '…' : cached || '';
      if (cached === undefined) {
        void this.plugin.previews.read(file, () => card.isConnected).then(value => {
          if (card.isConnected) text.textContent = value || '';
        });
      }
      card.append(title, text);
      card.addEventListener('click', event => {
        event.preventDefault();
        this.close();
        void this.app.workspace.openLinkText(file.path, '', Keymap.isModEvent(event)).catch(() => new Notice('ノートを開けませんでした。'));
      });
      cardsEl.append(card);
    }
  }

  // A card's popup goes off a corner of the card, overlapping that corner a little (below-right,
  // above-right, below-left, above-left: the first that fits, else the one with the most room), so
  // the cards beside and below it stay free to point at next. A link's popup goes just below the
  // link, or above it. Always inside the window. Returns whether it opened above the anchor.
  place(el, target, beside) {
    const win = target.ownerDocument.defaultView;
    const vw = win?.innerWidth || 1024;
    const vh = win?.innerHeight || 768;
    const width = Math.min(520, vw - 16);
    const height = Math.min(440, vh - 16);
    const r = target.getBoundingClientRect();
    let left;
    let top;
    let above;
    if (beside) {
      const o = 20; // overlap with the card's corner
      const corners = [
        [r.right - o, r.bottom - o, false], [r.right - o, r.top + o - height, true],
        [r.left + o - width, r.bottom - o, false], [r.left + o - width, r.top + o - height, true],
      ];
      const room = ([x, y]) => Math.max(0, Math.min(x + width, vw - 8) - Math.max(x, 8)) * Math.max(0, Math.min(y + height, vh - 8) - Math.max(y, 8));
      const best = corners.find(corner => room(corner) === width * height) || corners.reduce((a, b) => (room(b) > room(a) ? b : a));
      [left, top, above] = best;
    } else {
      left = r.left;
      top = r.bottom + 4;
      above = top + height > vh - 8;
      if (above) top = r.top - 4 - height;
    }
    left = Math.min(Math.max(8, left), vw - 8 - width);
    top = Math.min(Math.max(8, top), vh - 8 - height);
    Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    return above;
  }

  edit(entry, event) {
    // Taken before closing: a deeper popup's anchor is a link or card inside a popup that is about
    // to go, so the Home card anchors the handover.
    const card = this.stack[0];
    const box = entry.el.getBoundingClientRect?.();
    this.close();
    if (!card || entry.view.disposed || !card.anchor.isConnected) return;
    // Hover Editor opens 20 px below the pointer it is given; this puts it where the light popup was.
    const x = box ? box.left : event.clientX;
    const y = box ? box.top - 20 : event.clientY;
    // Sent as if Cmd were held: the click already asked for it, even when Settings → Page preview
    // requires Cmd for this source.
    const Ev = card.anchor.ownerDocument.defaultView?.MouseEvent;
    const hover = Ev ? new Ev('mouseover', { clientX: x, clientY: y, metaKey: true, ctrlKey: true }) : event;
    this.app.workspace.trigger('hover-link', {
      event: hover, source: HOVER_EDIT_SOURCE, hoverParent: entry.view, targetEl: card.anchor, linktext: entry.file.path, sourcePath: '',
    });
  }

  cancelClose() {
    if (this.closeTimer !== null) { clearTimeout(this.closeTimer); this.closeTimer = null; }
  }

  scheduleClose() {
    this.cancelClose();
    this.closeTimer = setTimeout(() => { this.closeTimer = null; this.close(); }, 300);
  }

  closeFrom(level) {
    while (this.stack.length > level) {
      const entry = this.stack.pop();
      entry.preview.dispose();
      entry.el.remove();
    }
    if (this.hoveredTarget && this.hoveredTarget.level >= level) this.hoveredTarget = null;
  }

  close() {
    this.cancelClose();
    this.cancelOpen();
    this.cancelChildClose();
    this.closeFrom(0);
    if (this.scoped) { this.app.keymap?.popScope(this.scope); this.scoped = false; }
  }

  // A view going away takes its popups with it.
  forget(view) {
    if (this.card?.view === view) this.close();
    if (this.hovered?.view === view) this.hovered = null;
  }

  dispose() {
    this.close();
    this.hovered = null;
    this.unlisten();
  }
}

// Rows come from sources in list order; a new source (e.g. another word list) is one more entry.
const SEARCH_SOURCES = [
  (search, query) => query ? [] : search.recent().map(file => ({ kind: 'note', file, recent: true })),
  (search, query) => query ? [{ kind: 'body', text: query }] : [],
  // With a Project/Area chosen on the Home: the same, within its notes.
  (search, query) => query && search.plugin.scope ? [{ kind: 'scopeBody', text: query, scope: search.plugin.scope }] : [],
  (search, query) => query ? matchNotes(search.notes(), query, search.recentPaths()).map(note => ({ kind: 'note', file: note.file, note })) : [],
  (search, query) => {
    const last = query.split(/\s+/).pop();
    return last ? complementWords(search.app, last).map(word => ({ kind: 'word', text: word })) : [];
  },
  (search, query, rows) => query && !rows.some(row => row.kind === 'note' && normalizeSearch(row.file.basename) === normalizeSearch(query))
    ? [{ kind: 'create', text: query }] : [],
];

class UnifiedSearch extends (SuggestModal || class {}) {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.cache = null;
    this.rows = new WeakMap(); // suggestion element → row, for the preview pane
    this.pane = null;
    this.setPlaceholder?.('ノートを探す（Enterで本文検索）');
    this.setInstructions?.([
      { command: 'Enter', purpose: '本文を検索（↑↓で候補を選べばそのノート）' },
      { command: 'Cmd+Enter', purpose: '新しいタブで開く' },
      { command: 'Esc', purpose: '閉じる' },
    ]);
    // Shift+Enter makes (or opens) the note named by the words, whatever row is selected.
    this.scope?.register?.(['Shift'], 'Enter', evt => {
      evt?.preventDefault?.();
      this.createFromInput();
      return false;
    });
  }

  workspaceReady() {
    if (this.composing) {
      this.refreshAfterComposition = true;
      return;
    }
    const query = this.inputEl.value.trim();
    if (query && this.pendingQuery === query) {
      this.pendingQuery = null;
      this.selectSuggestion({ kind: 'body', text: query });
      return;
    }
    this.inputEl.dispatchEvent(new (this.inputEl.ownerDocument?.defaultView?.Event || Event)('input'));
  }

  createFromInput() {
    if (this.plugin.startup?.ready == null) return;
    const query = (this.inputEl?.value || '').trim();
    if (!query) return;
    this.close();
    void this.plugin.createNote(query).catch(() => new Notice('ノートを作れませんでした。'));
  }

  onOpen() {
    super.onOpen?.();
    this.plugin.openSearchScreen = this;
    if (this.plugin.startup?.ready == null) {
      // Re-trimming alone cannot distinguish a submitted query from an edit or an IME commit.
      this.inputEl.addEventListener('input', () => { this.pendingQuery = null; });
      this.inputEl.addEventListener('compositionstart', () => {
        this.pendingQuery = null;
        this.composing = true;
      });
      this.inputEl.addEventListener('compositionend', () => {
        this.composing = false;
        if (this.refreshAfterComposition && this.plugin.openSearchScreen === this) {
          this.refreshAfterComposition = false;
          this.workspaceReady();
        }
      });
    }
    this.modalEl?.classList?.add('palmwiki-search');
    if (!this.plugin.settings.searchPreview || !this.modalEl) return;
    if (!wideEnoughForPreview(this.modalEl.ownerDocument?.defaultView || globalThis.activeWindow)) return;
    this.pane = new NotePreviewPane(this.app, this.modalEl, this.resultContainerEl, () => this.paneSelection(), {
      terms: () => (this.inputEl?.value || '').split(/\s+/).filter(Boolean),
      onLink: (link, source, event) => {
        this.close();
        void this.app.workspace.openLinkText(link, source, Keymap.isModEvent(event));
      },
    });
    this.pane.follow();
  }

  onClose() {
    this.pendingQuery = null;
    this.refreshAfterComposition = false;
    super.onClose?.();
    if (this.plugin.openSearchScreen === this) this.plugin.openSearchScreen = null;
    this.pane?.dispose();
    this.pane = null;
  }

  // Not named `selection`: Obsidian's Modal already uses that property.
  paneSelection() {
    const el = this.resultContainerEl?.querySelector('.suggestion-item.is-selected');
    const row = el ? this.rows.get(el) : null;
    if (row?.kind === 'note') return { file: row.file };
    return { hint: row?.kind === 'body' ? 'Enter で本文を検索します'
      : row?.kind === 'scopeBody' ? `選ぶと「${noteTitle(row.scope)}」とつながるノートの本文を検索します`
      : row?.kind === 'create' ? 'Enter でこの名前のノートを作ります'
      : row?.kind === 'word' ? '選ぶと入力に反映します' : '' };
  }

  notes() {
    // An open modal must not retain a list the plugin has invalidated. Avoid
    // enumerating the vault on every keystroke if nothing changed.
    if (this.plugin.getSearchableNotes) {
      if (!this.cache || this.cache !== this.plugin.noteSearchList) this.cache = this.plugin.getSearchableNotes();
    } else if (!this.cache) {
      this.cache = searchableNotes(this.app, this.plugin.settings.searchExcludeFolders);
    }
    return this.cache;
  }

  recentPaths() {
    return this.app.workspace.getLastOpenFiles?.() || [];
  }

  recent() {
    const excluded = this.plugin.settings.searchExcludeFolders;
    return this.recentPaths().map(path => this.app.vault.getAbstractFileByPath(path))
      .filter(file => file instanceof TFile && file.extension === 'md' && !inFolders(file.path, excluded));
  }

  getSuggestions(input) {
    const query = input.trim();
    // Let the user type immediately, but do not scan a partially restored vault,
    // offer to create duplicates or carry stale results across layout restoration.
    if (this.plugin.startup && this.plugin.startup.ready == null) {
      if (query !== this.pendingQuery) this.pendingQuery = null;
      return [{ kind: 'starting', text: query }];
    }
    const rows = [];
    for (const source of SEARCH_SOURCES) rows.push(...source(this, query, rows));
    return rows;
  }

  renderSuggestion(row, el) {
    this.rows.set(el, row);
    const doc = el.ownerDocument;
    const title = doc.createElement('div');
    const meta = doc.createElement('small');
    meta.className = 'palmwiki-search-meta';
    if (row.kind === 'starting') {
      title.textContent = row.text ? '読み込み後に本文を検索：「' + row.text + '」' : 'ノートを読み込んでいます。先に入力できます。';
    } else if (row.kind === 'note') {
      title.textContent = row.file.basename;
      const terms = normalizeSearch(this.inputEl?.value || '').split(/\s+/).filter(Boolean);
      const viaAlias = row.note && terms.length && !terms.every(term => row.note.titleKey.includes(term));
      const alias = viaAlias ? row.note.aliases.find(a => terms.some(term => normalizeSearch(a).includes(term))) : null;
      const folder = row.file.parent?.path && row.file.parent.path !== '/' ? row.file.parent.path : '';
      meta.textContent = [row.recent ? '最近開いた' : '', alias ? `別名: ${alias}` : '', folder].filter(Boolean).join(' · ');
    } else if (row.kind === 'body') {
      title.textContent = `本文を検索：「${row.text}」`;
      meta.textContent = { rank: 'リンクの多いノートから順に並べる', modified: '更新が新しい順に並べる', name: '名前順に並べる' }[this.plugin.settings.bodySearchOrder];
    } else if (row.kind === 'scopeBody') {
      title.textContent = `この中を検索：「${row.text}」`;
      meta.textContent = `「${noteTitle(row.scope)}」とつながるノートの本文から`;
    } else if (row.kind === 'word') {
      title.textContent = `語句の候補：${row.text}`;
      meta.textContent = 'Various Complements（選ぶと入力に反映）';
    } else {
      title.textContent = `新規作成：「${row.text}」`;
      meta.textContent = 'Shift+Enter';
    }
    title.className = 'palmwiki-search-title' + (row.kind === 'note' ? '' : ' is-action');
    el.append(title);
    if (meta.textContent) el.append(meta);
  }

  selectSuggestion(row, evt) {
    if (row.kind === 'starting') {
      if (this.composing || evt?.isComposing || evt?.keyCode === 229) return;
      if (!row.text || row.text !== this.inputEl.value.trim()) return;
      if (this.plugin.startup.ready == null) this.pendingQuery = row.text;
      else this.selectSuggestion({ kind: 'body', text: row.text }, evt);
      return;
    }
    if (row.kind === 'word' && this.inputEl) {
      // Complete the last word and keep the screen open.
      const words = this.inputEl.value.split(/(\s+)/);
      words[words.length - 1] = row.text;
      this.inputEl.value = words.join('') + ' ';
      this.inputEl.dispatchEvent(new (this.inputEl.ownerDocument?.defaultView?.Event || Event)('input'));
      return;
    }
    super.selectSuggestion(row, evt);
  }

  onChooseSuggestion(row, evt) {
    if (row.kind === 'body' || row.kind === 'scopeBody') {
      new BodySearch(this.app, this.plugin, row.text, row.kind === 'scopeBody' ? row.scope : null).open();
      return;
    }
    if (row.kind === 'create') { void this.plugin.createNote(row.text).catch(() => new Notice('ノートを作れませんでした。')); return; }
    if (row.kind !== 'note') return;
    const mode = evt && Keymap.isModEvent(evt);
    const leaf = mode ? this.app.workspace.getLeaf('tab') : this.app.workspace.getLeaf(false);
    void leaf.openFile(row.file, { active: true }).catch(() => new Notice('ノートを開けませんでした。'));
  }
}

// Body search ordered by link rank. Notes are read one by one while searching and their text is not
// kept (only a one-line excerpt per hit), so nothing stays in memory between searches; this matters
// on phones, where an in-memory index (Omnisearch) made Obsidian restart. Title matches were already
// offered on the unified search, so by default hits that link to the words come first ([[レシピ]], then
// links whose name contains them), then by link rank and last change; settings can order them newest
// first or by name instead.
const BODY_SEARCH_LIMIT = 200;
class BodySearch extends (SuggestModal || class {}) {
  // With scopePath, only that Project/Area's notes are searched (「この中を検索」).
  constructor(app, plugin, query, scopePath = null) {
    super(app);
    this.plugin = plugin;
    this.initial = query;
    this.scopePath = scopePath;
    this.scan = null;
    this.fileList = null;
    this.pending = null; // words waiting for typing to pause
    this.startTimer = null;
    this.rows = new WeakMap();
    this.pane = null;
    this.refreshTimer = null;
    this.drawn = null; // what the list shows: { scan, version }
    this.statusEl = null;
    this.limit = BODY_SEARCH_LIMIT + 1;
    this.emptyStateText = '本文に含むノートは見つかりませんでした。';
    this.setPlaceholder?.(`${scopePath ? `「${noteTitle(scopePath)}」の中の` : ''}本文を検索（リンクの多いノートから順）`);
    this.setInstructions?.([
      { command: 'Enter', purpose: 'ノートを開く' },
      { command: 'Cmd+Enter', purpose: '新しいタブで開く' },
      { command: 'Esc', purpose: '閉じる' },
    ]);
  }

  onOpen() {
    super.onOpen?.();
    if (this.inputEl) {
      this.inputEl.value = this.initial;
      this.inputEl.dispatchEvent(new (this.inputEl.ownerDocument?.defaultView?.Event || Event)('input'));
    }
    this.modalEl?.classList?.add('palmwiki-search');
    if (!this.plugin.settings.searchPreview || !this.modalEl) return;
    if (!wideEnoughForPreview(this.modalEl.ownerDocument?.defaultView || globalThis.activeWindow)) return;
    this.pane = new NotePreviewPane(this.app, this.modalEl, this.resultContainerEl, () => this.paneSelection(), {
      terms: () => (this.scan?.query || '').split(/\s+/).filter(Boolean),
      onLink: (link, source, event) => {
        this.close();
        void this.app.workspace.openLinkText(link, source, Keymap.isModEvent(event));
      },
    });
    this.pane.follow();
  }

  onClose() {
    super.onClose?.();
    if (this.scan) {
      if (this.scan.live && !this.scan.done) this.endScanCount(this.scan);
      this.scan.live = false;
    }
    for (const timer of [this.refreshTimer, this.startTimer]) if (timer !== null) clearTimeout(timer);
    this.refreshTimer = null;
    this.startTimer = null;
    this.pane?.dispose();
    this.pane = null;
  }

  endScanCount(scan) {
    if (!scan?.counted) return;
    scan.counted = false;
    if (typeof this.plugin.activeBodySearches === 'number') {
      this.plugin.activeBodySearches = Math.max(0, this.plugin.activeBodySearches - 1);
    }
  }

  // With the status line selected (as when the list first appears), the preview shows the top hit.
  paneSelection() {
    const el = this.resultContainerEl?.querySelector('.suggestion-item.is-selected');
    const row = el ? this.rows.get(el) : null;
    if (row?.kind === 'note') return { file: row.file };
    const top = el?.nextElementSibling ? this.rows.get(el.nextElementSibling) : null;
    return top?.kind === 'note' ? { file: top.file } : { hint: '' };
  }

  // The notes to search, listed once per screen.
  files() {
    if (!this.fileList) {
      let files = searchableFiles(this.app, this.plugin.settings.searchExcludeFolders);
      if (this.scopePath) {
        const paths = this.plugin.scopePaths(this.scopePath);
        files = files.filter(file => paths.has(file.path));
      }
      this.fileList = files;
    }
    return this.fileList;
  }

  // Starts reading the notes for a new query; earlier searches stop. When the earlier search finished
  // and the new words only narrow it (「せいび」 → 「せいび 機器」, 「せい」 → 「せいび」), only its hits are
  // read again, with notes changed since it started.
  start(query) {
    const previous = this.scan;
    if (previous) { this.endScanCount(previous); previous.live = false; }
    const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
    let files = this.files();
    let narrowed = false;
    if (previous?.done && narrowsQuery(previous.terms, terms)) {
      const hits = new Set(previous.hits.map(hit => hit.file.path));
      files = files.filter(file => hits.has(file.path) || file.stat.mtime >= previous.started);
      narrowed = true;
    }
    const scan = { query, terms, hits: [], version: 0, sorted: null, sortedKey: '', checked: 0, total: files.length, narrowed,
      done: !terms.length, live: true, counted: false, started: Date.now(), ms: 0 };
    this.scan = scan;
    if (scan.done) return;
    if (typeof this.plugin.activeBodySearches === 'number') {
      scan.counted = true;
      this.plugin.activeBodySearches++;
    }
    const ranks = this.plugin.settings.bodySearchOrder === 'rank' ? this.plugin.linkRanks() : new Map();
    // A note the raw-text test rules out cannot hold the words, so it is not normalized at all.
    let pretest = searchPretest(terms);
    let next = 0;
    const worker = async () => {
      while (next < files.length && scan.live) {
        const file = files[next++];
        if (file.stat.size <= MAX_SCAN_BYTES) {
          try {
            const text = await this.app.vault.cachedRead(file);
            if (!pretest) pretest = searchPretest(terms); // ready meanwhile
            if (!pretest || pretest(text)) {
              const key = normalizeSearch(text);
              if (terms.every(term => key.includes(term))) {
                scan.hits.push({ kind: 'note', file, rank: ranks.get(file.path) || 0, snippet: bodySnippet(text, key, terms),
                  tier: linkTier(this.app.metadataCache.getFileCache(file), terms) });
                scan.version++;
                this.refreshSoon();
              }
            }
          } catch { /* unreadable notes are skipped */ }
        }
        scan.checked++;
        if (scan.checked % 500 === 0) this.refreshSoon();
      }
    };
    void Promise.all(Array.from({ length: scanWorkers() }, worker)).then(() => {
      this.endScanCount(scan);
      if (!scan.live) return;
      scan.done = true;
      scan.ms = Date.now() - scan.started;
      this.refreshSoon(0);
    });
  }

  // While typing, the earlier reading stops at once and the new one starts when typing pauses.
  queueStart(query) {
    if (this.pending === query) return;
    if (this.scan && !this.scan.done) this.scan.live = false;
    if (this.startTimer !== null) clearTimeout(this.startTimer);
    this.pending = query;
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      const words = this.pending;
      this.pending = null;
      if (words === null) return;
      this.start(words);
      this.redraw();
    }, BODY_SEARCH_DELAY);
  }

  cancelPending() {
    if (this.startTimer !== null) clearTimeout(this.startTimer);
    this.startTimer = null;
    this.pending = null;
  }

  redraw() {
    this.inputEl?.dispatchEvent(new (this.inputEl.ownerDocument?.defaultView?.Event || Event)('input'));
  }

  // Updates the list as hits arrive, at most a few times a second. When only the count moved, the
  // status line changes in place and the list is not drawn again.
  refreshSoon(delay = 250) {
    if (this.refreshTimer !== null) { if (delay) return; clearTimeout(this.refreshTimer); }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const scan = this.scan;
      if (!this.inputEl || !scan?.live) return;
      if (this.drawn?.scan === scan && this.drawn.version === scan.version && this.statusEl?.isConnected) {
        this.statusEl.textContent = this.statusText(scan);
        return;
      }
      this.redraw();
    }, delay);
  }

  statusText(scan) {
    if (this.pending !== null) return '入力が止まったら検索します';
    const n = value => value.toLocaleString('ja-JP');
    const count = scan.hits.length;
    if (!scan.done) return `検索中 ${n(scan.checked)} / ${n(scan.total)}（${n(count)}件）`;
    const where = this.scopePath ? `「${noteTitle(this.scopePath)}」の中で` : '';
    const searched = scan.narrowed ? `前の結果から ${n(scan.total)}件` : `${n(scan.total)}件`;
    return `${where}本文に含むノート ${n(count)}件（${searched}を ${(scan.ms / 1000).toFixed(1)}秒で検索）${count > BODY_SEARCH_LIMIT ? `・上位${BODY_SEARCH_LIMIT}件を表示` : ''}`;
  }

  // Sorted once per change in the hits, not on every redraw.
  sortedHits(scan) {
    const order = this.plugin.settings.bodySearchOrder;
    const key = `${order}:${scan.version}`;
    if (scan.sorted && scan.sortedKey === key) return scan.sorted;
    const byTime = (a, b) => b.file.stat.mtime - a.file.stat.mtime;
    scan.sorted = [...scan.hits].sort(order === 'name' ? (a, b) => a.file.basename.localeCompare(b.file.basename, 'ja')
      : order === 'modified' ? byTime : (a, b) => b.tier - a.tier || b.rank - a.rank || byTime(a, b));
    scan.sortedKey = key;
    return scan.sorted;
  }

  getSuggestions(input) {
    const query = input.trim();
    const scan = this.scan;
    if (!scan) this.start(query); // the words from the unified search: at once
    else if (scan.query !== query || (!scan.live && !scan.done)) {
      if (normalizeSearch(query).trim()) this.queueStart(query);
      else { this.cancelPending(); this.start(query); }
    } else this.cancelPending(); // back to the words already searched
    const current = this.scan;
    if (!current.terms.length && this.pending === null) return [];
    this.drawn = { scan: current, version: current.version };
    const hits = current.terms.length ? this.sortedHits(current) : [];
    return [{ kind: 'status', text: this.statusText(current) }, ...hits.slice(0, BODY_SEARCH_LIMIT)];
  }

  renderSuggestion(row, el) {
    this.rows.set(el, row);
    const doc = el.ownerDocument;
    const title = doc.createElement('div');
    if (row.kind === 'status') {
      title.className = 'palmwiki-search-meta';
      title.textContent = row.text;
      this.statusEl = title;
      el.append(title);
      return;
    }
    title.className = 'palmwiki-search-title';
    const query = (this.scan?.query || '').trim();
    const words = query.split(/\s+/).filter(Boolean);
    title.textContent = row.file.basename;
    el.append(title);
    const why = row.tier === 2 ? `[[${query}]] へのリンクあり` : row.tier === 1 ? `「${query}」で始まる・終わる名前へのリンクあり` : '';
    if (row.snippet || why) {
      const meta = doc.createElement('small');
      meta.className = 'palmwiki-search-meta';
      if (why) meta.append(doc.createTextNode(why + (row.snippet ? ' · ' : '')));
      if (row.snippet) { const line = doc.createElement('span'); setHighlighted(line, row.snippet, words); meta.append(line); }
      el.append(meta);
    }
  }

  selectSuggestion(row, evt) {
    if (row.kind === 'status') return; // keep the screen open
    super.selectSuggestion(row, evt);
  }

  onChooseSuggestion(row, evt) {
    if (row.kind !== 'note') return;
    const leaf = evt && Keymap.isModEvent(evt) ? this.app.workspace.getLeaf('tab') : this.app.workspace.getLeaf(false);
    void leaf.openFile(row.file, { active: true }).catch(() => new Notice('ノートを開けませんでした。'));
  }
}

class LiteSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('p', { text: '一覧とフィルターはBases、検索はPalmWiki Home、ページ移動は選択したコマンドが担当します。' });
    if (Platform?.isMobile) {
      const { start, loading, header, ready, homeTap, searchTap } = this.plugin.startup;
      const timing = containerEl.createEl('details');
      timing.createEl('summary', { text: '起動時の処理時間' });
      const ms = value => value == null ? '未計測' : Math.round(value) + ' ms';
      timing.createEl('p', { text: '画面の読み込み開始からの経過時間です。ボタンの登録と表示には時間差があります。' });
      timing.createEl('div', { text: 'Homeの処理開始　' + ms(start) });
      timing.createEl('div', { text: '起動中のボタン　' + (loading == null ? this.plugin.startup.surface || '対象外' : ms(loading)) });
      if (this.plugin.startup.press != null) timing.createEl('div', { text: '最初にボタンに触れた時点　' + ms(this.plugin.startup.press) });
      if (homeTap != null) timing.createEl('div', { text: '起動中にホームを受付　' + ms(homeTap) });
      if (searchTap != null) timing.createEl('div', { text: '起動中に検索を受付　' + ms(searchTap) });
      timing.createEl('div', { text: '通常のボタン　' + ms(header) });
      timing.createEl('div', { text: '画面の準備完了　' + ms(ready) });
    }
    let homeInput;
    new Setting(containerEl).setName('Homeの.baseファイル')
      .setDesc('初めてHomeを押したときだけ作成します。既存ファイル・ノート・設定は上書きしません。')
      .addText(text => { homeInput = text; text.setValue(this.plugin.settings.homePath); })
      .addButton(btn => btn.setButtonText('保存').onClick(async () => {
        const path = safeHomePath(homeInput.getValue());
        if (!path) { new Notice('隠しフォルダを除くVault内の.baseパスを指定してください。'); return; }
        this.plugin.settings.homePath = path;
        try { await this.plugin.saveSettings(); new Notice('Homeのパスを保存しました。'); }
        catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('Home ボタンの表示名')
      .setDesc(`タイトルバーの左に出す文字です。空にすると Vault 名（${this.app.vault.getName()}）を出します。幅が狭いときはアイコンだけになります。`)
      .addText(text => text.setPlaceholder(this.app.vault.getName()).setValue(this.plugin.settings.homeLabel).onChange(async value => {
        this.plugin.settings.homeLabel = value.slice(0, 80);
        this.plugin.refreshBars();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('Home ボタンのアイコン')
      .addDropdown(dropdown => {
        for (const [icon, name] of Object.entries(HOME_ICONS)) dropdown.addOption(icon, name);
        dropdown.setValue(this.plugin.settings.homeIcon).onChange(async value => {
          this.plugin.settings.homeIcon = HOME_ICONS[value] ? value : 'home';
          this.plugin.refreshBars();
          try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
        });
      });
    new Setting(containerEl).setName('検索').setHeading()
      .setDesc('検索ボタンと Cmd+G は統合検索を開きます。語を入れると最近のノートと題名・別名の候補が出て、いちばん上の「本文を検索」で本文を探します。');
    new Setting(containerEl).setName('本文検索の並び順')
      .setDesc('「リンクの多い順」（PageRank）は、検索語へのリンク（[[語]]）があるノートを先にし、そのあと多くのノートから、またよく参照されるノートからリンクされているノートを上に並べます。中身のないページへのリンクも数えます。')
      .addDropdown(dropdown => dropdown
        .addOption('rank', 'リンクの多い順（PageRank）')
        .addOption('modified', '更新が新しい順')
        .addOption('name', '名前順')
        .setValue(this.plugin.settings.bodySearchOrder)
        .onChange(async value => {
          this.plugin.settings.bodySearchOrder = ['modified', 'name'].includes(value) ? value : 'rank';
          try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
        }));
    new Setting(containerEl).setName('リンクの多い順：日誌からのリンクを弱める')
      .setDesc('日誌（デイリーノートのフォルダ）からのリンクは、その日に触れたものすべてに向くので、順位への影響を4分の1にします。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.rankWeakDaily).onChange(async value => {
        this.plugin.settings.rankWeakDaily = value;
        this.plugin.invalidateRanks();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('リンクの多い順：下げるフォルダ')
      .setDesc('ここに入れたフォルダのノートは下に並びます（順位を10分の1にします）。完了した案件やアーカイブなど。カンマで区切ります。空にすると下げません。')
      .addText(text => text.setValue(this.plugin.settings.rankDownFolders.join(', ')).onChange(async value => {
        this.plugin.settings.rankDownFolders = value.split(',').map(f => f.trim().replace(/\/+$/, '')).filter(Boolean).slice(0, 50);
        this.plugin.invalidateRanks();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('検索から外すフォルダ')
      .setDesc('統合検索の候補と本文検索の対象に入れないフォルダ（カンマ区切り）。Obsidian の「除外ファイル」も外します。')
      .addText(text => text.setValue(this.plugin.settings.searchExcludeFolders.join(', ')).onChange(async value => {
        this.plugin.settings.searchExcludeFolders = value.split(',').map(f => f.trim().replace(/\/+$/, '')).filter(Boolean).slice(0, 50);
        this.plugin.invalidateSearchCache();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('検索画面にプレビューを表示')
      .setDesc('選んでいるノートを、統合検索と本文検索の画面の右側に表示し、検索語に印を付けます。幅の狭い画面（スマホ）では表示しません。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.searchPreview).onChange(async value => {
        this.plugin.settings.searchPreview = value;
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('貼り付け').setHeading();
    new Setting(containerEl).setName('Cosense に近い貼り付け')
      .setDesc('引用（> ）の行に複数行を貼ると、すべての行が引用になります。YouTube の URL だけを空の行に貼ると、その場で再生できる埋め込みになります。Cmd+Shift+V で URL を貼ると、ページの題名のリンクになります（iPhone・iPad ではコマンド「Paste URL as titled link」）。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.cosensePaste).onChange(async value => {
        this.plugin.settings.cosensePaste = value;
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('ホームのカード').setHeading();
    new Setting(containerEl).setName('ホームのカードは軽いプレビューで表示')
      .setDesc('Cmd を押しながらカードにマウスを乗せると、読むだけの軽いプレビューを出します。中をクリックすると編集できるプレビュー（Hover Editor）に切り替わります。オフにすると、はじめから編集できるプレビューを出します。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.cardPopover).onChange(async value => {
        this.plugin.settings.cardPopover = value;
        if (!value) this.plugin.cardPopover?.close();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    new Setting(containerEl).setName('マウスでの小窓の開き方')
      .setDesc('「ホバーのみ」では、カードやリンクの上でマウスを約0.3秒止めると開きます（ボタンを押している間と、文字を打った直後は開きません）。どちらでも Cmd/Ctrl を押せばすぐ開きます。2hop-links-plus と同じです。タッチ操作では、この設定によらずカードを約0.5秒長押しすると読むためのプレビューを開きます。')
      .addDropdown(dropdown => dropdown
        .addOption('mod', 'Cmd/Ctrl + ホバー')
        .addOption('hover', 'ホバーのみ')
        .setValue(this.plugin.settings.popupTrigger)
        .onChange(async value => {
          this.plugin.settings.popupTrigger = value === 'hover' ? 'hover' : 'mod';
          try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
        }));
    new Setting(containerEl).setName('小窓の関連カードの列の位置')
      .setDesc('「自動」は、プレビューをマウスの近くに置き、列を遠い側に置きます。')
      .addDropdown(dropdown => dropdown
        .addOption('above', 'プレビューの上')
        .addOption('below', 'プレビューの下')
        .addOption('auto', '自動')
        .setValue(this.plugin.settings.popupCardsPosition)
        .onChange(async value => {
          this.plugin.settings.popupCardsPosition = ['below', 'auto'].includes(value) ? value : 'above';
          try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
        }));
    new Setting(containerEl).setName('最初に表示するカード件数')
      .setDesc('Home を開いたときに最初に並べるカードの件数です（標準は40件）。下にスクロールすると続きを読み込みます。')
      .addDropdown(dropdown => {
        const current = this.plugin.initialCards();
        const options = [...new Set([...INITIAL_CARDS_OPTIONS, current])].sort((a, b) => a - b);
        for (const count of options) dropdown.addOption(String(count), count === INITIAL_CARDS ? `${count}件（標準）` : `${count}件`);
        dropdown.setValue(String(current)).onChange(async value => {
          this.plugin.settings.initialCards = normalizeInitialCards(value);
          for (const view of this.plugin.cardViews) { view.limit = this.plugin.initialCards(); view.render(); }
          try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
        });
      });
    new Setting(containerEl).setName('カードに画像を表示')
      .setDesc('最初のローカルPNG・JPEG・WebP（2 MiB以下）のみ。表示付近で読み込みます。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.showImages).onChange(async value => {
        this.plugin.settings.showImages = value;
        for (const view of this.plugin.cardViews) view.refreshImages();
        try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
      }));
    const registry = commandBridge(this.app);
    const commands = (registry?.listCommands() || []).filter(c => !c.id.startsWith(`${this.plugin.manifest.id}:`))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const [key, label] of [['switchCommand', 'ページ切り替えのコマンド']]) {
      new Setting(containerEl).setName(label).setDesc('コマンド「Open page switcher」で開くコマンドです（Another Quick Switcher など）。未設定なら Obsidian のクイックスイッチャーを開きます。')
        .addDropdown(dropdown => {
          dropdown.addOption('', '未設定');
          const selected = this.plugin.settings[key];
          if (selected && !commands.some(c => c.id === selected)) dropdown.addOption(selected, `${selected}（未登録）`);
          for (const command of commands) dropdown.addOption(command.id, command.name);
          dropdown.setValue(selected).onChange(async value => {
            this.plugin.settings[key] = value;
            try { await this.plugin.saveSettings(); } catch { new Notice('設定を保存できませんでした。'); }
          });
        });
    }
  }
}

module.exports = PalmWikiHome;
