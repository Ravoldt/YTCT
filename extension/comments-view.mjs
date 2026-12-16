import {
  computeDatasetStats, countActiveFilters, defaultFilters, diagnoseFilters, fuseSearchResults,
  fuzzyMatchScore, isCreatorRecord, recordPassesFilters, semanticModelSpec, threadPassesThreadFilters,
  validateRegex,
} from './search-engine.mjs';

const { commentTimestamps, parseLikes, timelineFor, activeTimestamps, sidebarPreview, sourceLink, formatDuration } = YTCT;
const PAGE_SIZE = 45;
export const AUTO_SCROLL_EASING = 'cubic-bezier(0.40, 0.00, 0.20, 1.00)';

export function computeSteppedAutoScrollPlan({
  items = [],
  viewportTop = 0,
  viewportBottom = 400,
  scrollTop = 0,
  maxScrollTop = 0,
  wpm = 200,
  durationMs = 500,
  carryMs = 0,
} = {}) {
  const remainingScroll = Math.max(0, maxScrollTop - scrollTop);
  if (remainingScroll <= 1) {
    return { done: true, deltaY: 0, pauseMs: 0, carryMs: 0, bundledCount: 0, chunked: false };
  }
  const speedWpm = Math.max(60, Math.min(600, Number(wpm) || 200));
  const animMs = Math.max(100, Math.min(2000, Number(durationMs) || 500));
  const viewportHeight = Math.max(120, viewportBottom - viewportTop);
  const margin = 8;
  const maxStep = Math.max(80, Math.floor(viewportHeight * 0.72));
  const minPauseMs = Math.max(700, Math.min(1800, Math.round(animMs * 1.4)));
  const minCycleMs = animMs + minPauseMs;
  const maxPauseMs = 25000;
  const clampedCarry = Math.max(-1500, Math.min(1500, Number(carryMs) || 0));

  const firstIdx = items.findIndex((it) => it.bottom > viewportBottom - 2);
  if (firstIdx < 0) {
    return {
      done: false,
      deltaY: Math.min(remainingScroll, maxStep),
      pauseMs: minPauseMs,
      carryMs: 0,
      bundledCount: 1,
      chunked: false,
    };
  }

  const first = items[firstIdx];
  const firstNeeded = Math.max(1, Math.ceil(first.bottom - viewportBottom + margin));

  // Single large comment taller than one step: advance in readable viewport chunks
  // with pause time scaled to the visible fraction revealed.
  if (firstNeeded > maxStep) {
    const deltaY = Math.min(remainingScroll, maxStep);
    const revealedFrac = Math.max(0.15, Math.min(1, deltaY / Math.max(1, first.height)));
    const chunkWords = Math.max(4, Math.max(1, first.words) * revealedFrac);
    const idealCycleMs = (chunkWords / speedWpm) * 60000 + clampedCarry;
    const rawPause = idealCycleMs - animMs;
    const pauseMs = Math.round(Math.max(minPauseMs, Math.min(maxPauseMs, rawPause)));
    const nextCarry = Math.max(-1500, Math.min(1500, Math.round(rawPause - pauseMs)));
    return { done: false, deltaY, pauseMs, carryMs: nextCarry, bundledCount: 1, chunked: true };
  }

  // Normal or short comments: bundle consecutive very-short comments into a single smooth step
  // so text always stays stationary long enough to read while averaging the configured WPM.
  let endIdx = firstIdx;
  let targetBottom = first.bottom;
  let totalWords = Math.max(1, first.words);
  let idealCycleMs = (totalWords / speedWpm) * 60000 + clampedCarry;

  while (idealCycleMs < minCycleMs && endIdx + 1 < items.length) {
    const candidate = items[endIdx + 1];
    const candidateNeeded = Math.ceil(candidate.bottom - viewportBottom + margin);
    if (candidateNeeded > maxStep) break;
    endIdx++;
    targetBottom = candidate.bottom;
    totalWords += Math.max(1, candidate.words);
    idealCycleMs = (totalWords / speedWpm) * 60000 + clampedCarry;
  }

  const rawDelta = Math.max(1, Math.ceil(targetBottom - viewportBottom + margin));
  const deltaY = Math.min(remainingScroll, maxStep, rawDelta);
  const rawPause = idealCycleMs - animMs;
  const pauseMs = Math.round(Math.max(minPauseMs, Math.min(maxPauseMs, rawPause)));
  const nextCarry = Math.max(-1500, Math.min(1500, Math.round(rawPause - pauseMs)));

  return {
    done: false,
    deltaY,
    pauseMs,
    carryMs: nextCarry,
    bundledCount: endIdx - firstIdx + 1,
    chunked: false,
  };
}

export function cubicBezierEase(progress, x1 = 0.4, y1 = 0, x2 = 0.2, y2 = 1) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const sampleX = (t) => ((3 * (1 - t) * (1 - t) * x1 + 3 * (1 - t) * t * x2) * t) + t * t * t;
  const sampleY = (t) => ((3 * (1 - t) * (1 - t) * y1 + 3 * (1 - t) * t * y2) * t) + t * t * t;
  let lo = 0;
  let hi = 1;
  let t = progress;
  for (let i = 0; i < 14; i++) {
    const x = sampleX(t);
    if (Math.abs(x - progress) < 1e-5) break;
    if (x < progress) lo = t;
    else hi = t;
    t = (lo + hi) * 0.5;
  }
  return sampleY(t);
}

export function countWords(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function collectTextNodes(root, out = []) {
  if (!root) return out;
  const children = root.childNodes || root.children || [];
  for (const child of children) {
    if (!child) continue;
    if (child.nodeType === 3 || (typeof child.nodeValue === 'string' && !child.tagName)) {
      if (child.nodeValue) out.push(child);
    } else if (child.childNodes?.length || child.children?.length) {
      collectTextNodes(child, out);
    }
  }
  return out;
}

// Counts exact visible words inside a clamped (-webkit-line-clamp) or viewport-bounded element
// by binary-searching word ranges against clip bounds in O(log W) range measurements.
export function countVisibleWordsInElement(element, {
  clipTop = -Infinity,
  clipBottom = Infinity,
  fallbackText = '',
  measureWordRect = null,
} = {}) {
  const raw = fallbackText || element?.textContent || '';
  const fallbackCount = countWords(raw);
  if (!element || !Number.isFinite(clipBottom)) return fallbackCount;
  const canMeasureRange = typeof measureWordRect === 'function'
    || (typeof document !== 'undefined' && typeof document.createRange === 'function');
  if (!canMeasureRange) return fallbackCount;

  const textNodes = collectTextNodes(element);
  const words = [];
  for (const node of textNodes) {
    const str = String(node.nodeValue || '');
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str)) !== null) {
      words.push({ node, start: m.index, end: m.index + m[0].length, text: m[0] });
    }
  }
  if (!words.length) return fallbackCount;

  const range = typeof measureWordRect === 'function' ? null : document.createRange();
  const rectOf = (idx) => {
    const w = words[idx];
    if (typeof measureWordRect === 'function') return measureWordRect(w, idx);
    try {
      range.setStart(w.node, w.start);
      range.setEnd(w.node, w.end);
      const rects = range.getClientRects?.();
      if (rects && rects.length) return rects[0];
      return range.getBoundingClientRect();
    } catch {
      return null;
    }
  };
  const midYOf = (idx) => {
    const r = rectOf(idx);
    if (!r || (r.height <= 0 && r.width <= 0)) return NaN;
    return r.top + r.height * 0.5;
  };

  if (!Number.isFinite(midYOf(0))) return fallbackCount;

  let firstIdx = 0;
  if (Number.isFinite(clipTop)) {
    let lo = 0;
    let hi = words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const y = midYOf(mid);
      if (Number.isFinite(y) && y < clipTop) lo = mid + 1;
      else hi = mid;
    }
    firstIdx = lo;
  }

  let lo = firstIdx;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const y = midYOf(mid);
    if (Number.isFinite(y) && y <= clipBottom) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, lo - firstIdx);
}

export function computeExpandedCommentPauseMs({
  newlyRevealedWords = 0,
  wpm = 200,
  durationMs = 500,
  minPauseMs = 1500,
  maxPauseMs = 90000,
} = {}) {
  const speedWpm = Math.max(60, Math.min(600, Number(wpm) || 200));
  const animMs = Math.max(100, Math.min(2000, Number(durationMs) || 500));
  const words = Math.max(0, Number(newlyRevealedWords) || 0);
  if (words <= 0) return minPauseMs;
  const idealMs = (words / speedWpm) * 60000 - animMs;
  return Math.round(Math.max(minPauseMs, Math.min(maxPauseMs, idealMs)));
}

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHighlightRegex(query, isRegex) {
  const q = String(query || '').trim();
  if (!q) return null;
  if (isRegex) {
    const check = validateRegex(q);
    if (!check.ok || !check.regex) return null;
    try { return new RegExp(check.regex.source, 'gi'); } catch { return null; }
  }
  const words = q.match(/[\p{L}\p{N}_@]+/gu) || q.split(/\s+/).filter(Boolean);
  const terms = [...new Set(words.filter((w) => w.length >= 2))].slice(0, 12);
  if (!terms.length) return null;
  try { return new RegExp('(' + terms.map(escapeRegExp).join('|') + ')', 'gi'); } catch { return null; }
}

function appendHighlightedChunk(node, chunk, highlightRegex) {
  if (!chunk) return;
  if (!highlightRegex) {
    node.append(chunk);
    return;
  }
  highlightRegex.lastIndex = 0;
  let last = 0;
  let marks = 0;
  let match;
  while ((match = highlightRegex.exec(chunk)) !== null && marks < 40) {
    if (match[0].length === 0) {
      highlightRegex.lastIndex++;
      continue;
    }
    if (match.index > last) node.append(chunk.slice(last, match.index));
    const mark = document.createElement('mark');
    mark.textContent = match[0];
    node.append(mark);
    last = match.index + match[0].length;
    marks++;
  }
  if (last < chunk.length) node.append(chunk.slice(last));
}

function safeEmoteUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
    if (['i.ytimg.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com'].includes(url.hostname)
      || /^yt\d+\.ggpht\.com$/.test(url.hostname)
      || /^lh\d+\.googleusercontent\.com$/.test(url.hostname)) return url.href;
    if (url.hostname === 'www.youtube.com' && /^\/s\/(?:gaming\/)?emoji\//.test(url.pathname)) return url.href;
  } catch {}
  return '';
}

function appendTextWithEmotes(node, chunk, emotes, highlightRegex) {
  if (!chunk) return;
  const entries = emotes && typeof emotes === 'object' ? Object.entries(emotes) : [];
  if (!entries.length) {
    appendHighlightedChunk(node, chunk, highlightRegex);
    return;
  }
  const valid = new Map();
  for (const [code, rawUrl] of entries) {
    if (!code) continue;
    const url = safeEmoteUrl(rawUrl);
    if (url) valid.set(code, url);
  }
  if (!valid.size) {
    appendHighlightedChunk(node, chunk, highlightRegex);
    return;
  }
  const keys = [...valid.keys()].sort((a, b) => b.length - a.length);
  let pattern;
  try { pattern = new RegExp('(' + keys.map(escapeRegExp).join('|') + ')', 'g'); }
  catch { appendHighlightedChunk(node, chunk, highlightRegex); return; }
  let last = 0;
  let match;
  while ((match = pattern.exec(chunk)) !== null) {
    if (match.index > last) appendHighlightedChunk(node, chunk.slice(last, match.index), highlightRegex);
    const code = match[0];
    const url = valid.get(code);
    if (url) {
      const img = document.createElement('img');
      img.className = 'yt-emote';
      img.src = url;
      img.alt = code;
      img.title = code;
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => { img.replaceWith(document.createTextNode(code)); }, { once: true });
      node.append(img);
    } else {
      appendHighlightedChunk(node, code, highlightRegex);
    }
    last = match.index + code.length;
  }
  if (last < chunk.length) appendHighlightedChunk(node, chunk.slice(last), highlightRegex);
}

export function parsePublishedAgeSeconds(published) {
  const raw = String(published || '').replace(/\(edited\)/gi, '').trim().toLowerCase();
  if (!raw) return Number.POSITIVE_INFINITY;
  if (raw === 'just now' || raw === 'now' || raw.startsWith('moment')) return 0;
  if (raw === 'yesterday') return 86400;
  const match = raw.match(/^(a|an|\d+)\s+(second|sec|s|minute|min|m|hour|hr|h|day|d|week|wk|w|month|mo|year|yr|y)s?\s+ago\b/);
  if (!match) return Number.POSITIVE_INFINITY;
  const amount = match[1] === 'a' || match[1] === 'an' ? 1 : Number(match[1]);
  if (!Number.isFinite(amount)) return Number.POSITIVE_INFINITY;
  const unit = match[2];
  if (unit.startsWith('s')) return amount;
  if (unit === 'm' || unit.startsWith('min')) return amount * 60;
  if (unit.startsWith('h')) return amount * 3600;
  if (unit.startsWith('d')) return amount * 86400;
  if (unit.startsWith('w')) return amount * 604800;
  if (unit.startsWith('mo')) return amount * 2592000;
  if (unit.startsWith('y')) return amount * 31536000;
  return Number.POSITIVE_INFINITY;
}

export function commentThreads(records) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const owners = new Map();
  const threads = new Map();
  for (const record of records) {
    let current = record;
    const visited = new Set();
    while (byId.has(current.parent) && !visited.has(current.parent)) {
      visited.add(current.id);
      if (owners.has(current.parent)) {
        current = byId.get(owners.get(current.parent));
        break;
      }
      current = byId.get(current.parent);
    }
    owners.set(record.id, current.id);
    if (!threads.has(current.id)) threads.set(current.id, { root: current, replies: [] });
    if (record.id !== current.id) threads.get(current.id).replies.push(record);
  }
  return { owners, threads: [...threads.values()].sort((a, b) => parseLikes(b.root.likes) - parseLikes(a.root.likes)) };
}

export function timestampAnchor(key, seconds, seek, label) {
  const location = sourceLink(key);
  location.searchParams.set('t', seconds + 's');
  const link = document.createElement('a');
  link.href = location.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  if (label) link.textContent = label;
  link.addEventListener('click', async (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    try { if (await seek(seconds)) return; } catch {}
    await chrome.tabs.create({ url: location.href }).catch(() => {});
  });
  return link;
}

function appendCommentText(node, text, key, duration, seek, highlightRegex = null, emotes = null) {
  if (!key.startsWith('video:')) {
    appendTextWithEmotes(node, text, emotes, highlightRegex);
    return;
  }
  const hits = commentTimestamps(text, duration).sort((a, b) => a.index - b.index);
  let start = 0;
  for (const hit of hits) {
    appendTextWithEmotes(node, text.slice(start, hit.index), emotes, highlightRegex);
    node.append(timestampAnchor(key, hit.seconds, seek, hit.label));
    start = hit.index + hit.label.length;
  }
  appendTextWithEmotes(node, text.slice(start), emotes, highlightRegex);
}

function svg(path) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', '0 0 24 24');
  node.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(node.namespaceURI, 'path');
  line.setAttribute('d', path);
  node.append(line);
  return node;
}

function button(label, style, action) {
  const node = document.createElement('button');
  node.className = style;
  node.type = 'button';
  node.textContent = label;
  node.addEventListener('click', action);
  return node;
}

function safeAvatar(raw) {
  return YTCT.expandAvatarUrl ? YTCT.expandAvatarUrl(raw) : '';
}

function likesOf(thread) {
  return parseLikes(thread.root?.likes ?? thread.likes);
}

function exceedsClampLines(node) {
  if (!node || !node.clientHeight) return true;
  if (typeof getComputedStyle !== 'function') return true;
  const style = getComputedStyle(node);
  let lineHeight = parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) {
    const fontSize = parseFloat(style.fontSize) || 14;
    lineHeight = fontSize * 1.45;
  }
  return node.scrollHeight > lineHeight * 4 + 2;
}

export function visibleRootIds(visible = []) {
  const ids = [];
  for (const item of visible || []) {
    const id = item?.kind === 'stack' ? item.threads?.[0]?.root?.id : item?.thread?.root?.id;
    if (id) ids.push(id);
  }
  return ids;
}

// Classifies which newly added root comments should carry a "New" badge:
// - Never marks on initial render (no previous comments or nothing seen yet).
// - Marks comments inserted strictly between already-viewed comments (works for both
//   top-down AND bottom-up reading).
// - Marks comments inserted at the top above an already-viewed top comment when reading
//   top-down (i.e., there are no unread existing comments above the first seen comment).
// - Never marks comments sorted below the last seen comment (unread ahead of scroll).
export function classifyNewCommentMarks({ visibleIds = [], prevIds = new Set(), seenIds = new Set(), existingNewIds = new Set() } = {}) {
  const marked = new Set();
  if (!Array.isArray(visibleIds) || !visibleIds.length) return marked;
  const prev = prevIds instanceof Set ? prevIds : new Set(prevIds || []);
  const seen = seenIds instanceof Set ? seenIds : new Set(seenIds || []);
  const existingNew = existingNewIds instanceof Set ? existingNewIds : new Set(existingNewIds || []);
  if (!prev.size || !seen.size) return marked;
  let minSeenIdx = -1;
  let maxSeenIdx = -1;
  for (let i = 0; i < visibleIds.length; i++) {
    if (seen.has(visibleIds[i])) {
      if (minSeenIdx === -1) minSeenIdx = i;
      maxSeenIdx = i;
    }
  }
  if (minSeenIdx === -1) return marked;
  let hasOldUnseenBeforeMin = false;
  for (let i = 0; i < minSeenIdx; i++) {
    const id = visibleIds[i];
    if (prev.has(id) && !seen.has(id) && !existingNew.has(id)) {
      hasOldUnseenBeforeMin = true;
      break;
    }
  }
  for (let i = 0; i < visibleIds.length; i++) {
    const id = visibleIds[i];
    if (prev.has(id) || seen.has(id)) continue;
    const betweenSeen = i > minSeenIdx && i < maxSeenIdx;
    const insertedAboveSeenTop = i < minSeenIdx && !hasOldUnseenBeforeMin;
    if (betweenSeen || insertedAboveSeenTop) marked.add(id);
  }
  return marked;
}

// Computes clustered scrollbar marker positions (ratio 0..1) for every visible
// comment marked "New", merging adjacent ticks within `minGapPx` into a single
// clickable cluster marker.
export function computeNewScrollbarMarkers({
  items = [],
  trackHeight = 300,
  minGapPx = 5,
} = {}) {
  if (!Array.isArray(items) || !items.length) return [];
  const height = Math.max(40, Number(trackHeight) || 300);
  const gap = Math.max(0, Number(minGapPx) || 0);
  const sorted = items
    .filter((item) => item && item.id && Number.isFinite(item.ratio))
    .map((item) => ({
      id: item.id,
      ratio: Math.min(0.992, Math.max(0.008, Number(item.ratio))),
    }))
    .sort((a, b) => a.ratio - b.ratio);
  if (!sorted.length) return [];
  const clusters = [];
  for (const entry of sorted) {
    const posPx = entry.ratio * height;
    const prev = clusters[clusters.length - 1];
    if (prev && Math.abs(posPx - prev._anchorPx) < gap) {
      prev.ids.push(entry.id);
      prev.count++;
    } else {
      clusters.push({
        commentId: entry.id,
        ids: [entry.id],
        count: 1,
        ratio: entry.ratio,
        _anchorPx: posPx,
      });
    }
  }
  return clusters.map(({ _anchorPx, ...rest }) => rest);
}

export class CommentsView {
  constructor({ list, inner = null, scrollMarkers = null, count, follow, timestampOnly, playhead = null, seek, onFilterChange = null, onRequestReplies = null, onFollowChange = null, onReadMoreToggle = null, getBottomObstruction = null }) {
    Object.assign(this, { list, inner: inner || list, scrollMarkers, count, follow, timestampOnly, playhead, seek, onFilterChange, onRequestReplies, onFollowChange, onReadMoreToggle, getBottomObstruction });
    this.settings = YTCT.settingsDefaults;
    this.lastWidth = 0;
    this.resizeFrame = 0;
    this.activeScrollAnim = null;
    this.reset('');
    // Timestamp-only mode is the one place playback following is on by default.
    timestampOnly.addEventListener('change', () => {
      this.cancelAutoScrollAnimation();
      this.saveModeScroll(timestampOnly.checked ? this.feedSort : 'timestamps');
      this.setFollow(timestampOnly.checked);
      this.updatePlayhead();
      this.filter({ restoreState: this.modeScrollState.get(this.getViewMode()) || null });
    });
    follow.addEventListener('click', () => {
      if (!this.timestampOnly.checked) return;
      this.clearFocused();
      this.setFollow(true);
      this.tick(this.media, true);
    });
    this.breakSyncOnScroll();
    this.watchResize();
    this.watchAutoLoad();
  }

  watchAutoLoad() {
    this.autoLoadFrame = 0;
    const onScroll = () => {
      if (!this.visible?.length) return;
      if (typeof requestAnimationFrame === 'function') {
        if (this.autoLoadFrame) return;
        this.autoLoadFrame = requestAnimationFrame(() => {
          this.autoLoadFrame = 0;
          this.checkAutoLoad();
          this.markVisibleAsSeen();
        });
      } else {
        this.checkAutoLoad();
        this.markVisibleAsSeen();
      }
    };
    this.list.addEventListener('scroll', onScroll, { passive: true });
  }

  checkAutoLoad() {
    if (!this.entry || !this.visible?.length) return false;
    const threshold = 300;
    let loaded = false;
    if (this.last < this.visible.length) {
      const remainingBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight;
      if (remainingBottom <= threshold) {
        loaded = this.loadMoreBottom() || loaded;
      }
    }
    if (this.first > 0 && this.list.scrollTop <= threshold && performance.now() >= (this.scrollGuard || 0)) {
      loaded = this.loadMoreTop() || loaded;
    }
    return loaded;
  }

  loadMoreBottom(count = PAGE_SIZE) {
    if (!this.visible?.length || this.last >= this.visible.length) return false;
    const start = this.last;
    const end = Math.min(this.visible.length, start + Math.max(1, count));
    if (end <= start) return false;
    this.last = end;
    const fragment = document.createDocumentFragment();
    for (const item of this.visible.slice(start, end)) {
      fragment.append(item.kind === 'stack' ? this.renderStack(item) : this.renderThread(item.thread));
    }
    this.inner.append(fragment);
    this.updateMarks();
    this.markVisibleAsSeen();
    this.updateNewScrollbarMarkers();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.nodes?.size) this.syncReadMore();
        this.updateNewScrollbarMarkers();
      });
    }
    return true;
  }

  loadMoreTop(count = PAGE_SIZE) {
    if (!this.visible?.length || this.first <= 0) return false;
    const end = this.first;
    const start = Math.max(0, end - Math.max(1, count));
    if (start >= end) return false;
    this.first = start;
    const prevHeight = this.list.scrollHeight;
    const prevTop = this.list.scrollTop;
    const fragment = document.createDocumentFragment();
    for (const item of this.visible.slice(start, end)) {
      fragment.append(item.kind === 'stack' ? this.renderStack(item) : this.renderThread(item.thread));
    }
    this.holdScroll();
    this.inner.prepend(fragment);
    this.updateMarks();
    const addedHeight = this.list.scrollHeight - prevHeight;
    if (addedHeight > 0) this.list.scrollTop = prevTop + addedHeight;
    this.expectedScrollTop = this.list.scrollTop;
    this.markVisibleAsSeen();
    this.updateNewScrollbarMarkers();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.nodes?.size) this.syncReadMore();
        this.updateNewScrollbarMarkers();
      });
    }
    return true;
  }

  // Ensures comments cited in an Ask answer are loaded in the side panel (not hidden past the current window).
  ensureCommentsLoaded(ids) {
    if (!Array.isArray(ids) || !ids.length || !this.visible?.length) return false;
    const threadsOf = (item) => (item.kind === 'stack' ? item.threads : [item.thread]);
    let targetLast = this.last;
    let targetFirst = this.first;
    const maxExpand = 250;
    for (const id of ids) {
      if (!this.byId.has(id) || this.nodes.has(id)) continue;
      const root = this.owners.get(id);
      const index = this.visible.findIndex((item) => threadsOf(item).some((thread) => thread.root.id === root));
      if (index < 0) continue;
      if (index >= this.last && index < this.last + maxExpand) {
        targetLast = Math.max(targetLast, Math.min(this.visible.length, index + 6));
      } else if (index < this.first && this.first - index <= maxExpand) {
        targetFirst = Math.min(targetFirst, Math.max(0, index - 4));
      }
    }
    let changed = false;
    if (targetLast > this.last) changed = this.loadMoreBottom(targetLast - this.last) || changed;
    if (targetFirst < this.first) changed = this.loadMoreTop(this.first - targetFirst) || changed;
    return changed;
  }

  watchResize() {
    const schedule = () => {
      const width = this.list.clientWidth;
      const widthChanged = !!width && width !== this.lastWidth;
      if (widthChanged) this.lastWidth = width;
      if (!widthChanged && !this.scrollMarkerIds?.size) return;
      if (typeof requestAnimationFrame === 'function') {
        if (this.resizeFrame) cancelAnimationFrame(this.resizeFrame);
        this.resizeFrame = requestAnimationFrame(() => {
          this.resizeFrame = 0;
          if (widthChanged && this.nodes?.size) this.syncReadMore();
          this.updateNewScrollbarMarkers();
        });
      } else {
        if (widthChanged && this.nodes?.size) this.syncReadMore();
        this.updateNewScrollbarMarkers();
      }
    };
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(schedule);
      this.resizeObserver.observe(this.list);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', schedule, { passive: true });
    }
  }

  // Only break sync when the user scrolls the last highlighted comment completely off-screen.
  breakSyncOnScroll() {
    this.list.addEventListener('scroll', () => {
      if (!this.following) return;
      if (performance.now() < (this.scrollGuard || 0)) return;
      if (this.expectedScrollTop !== null && Math.abs(this.list.scrollTop - this.expectedScrollTop) <= 2) {
        this.expectedScrollTop = null;
        return;
      }
      if (this.lastHighlightedId && !this.isVisibleInList(this.lastHighlightedId)) {
        this.setFollow(false);
      }
    }, { passive: true });
  }

  getVisibleBottom(listRect = this.list.getBoundingClientRect()) {
    const raw = typeof this.getBottomObstruction === 'function' ? Number(this.getBottomObstruction()) || 0 : 0;
    const clamped = Math.max(0, Math.min(raw, Math.max(0, listRect.height - 48)));
    return listRect.bottom - clamped;
  }

  isVisibleInList(id) {
    const row = this.nodes.get(id);
    if (!row) return false;
    const listRect = this.list.getBoundingClientRect();
    const visibleBottom = this.getVisibleBottom(listRect);
    const itemRect = row.element.getBoundingClientRect();
    return itemRect.bottom > listRect.top && itemRect.top < visibleBottom;
  }

  updatePlayhead() {
    if (!this.playhead) return;
    const show = this.timestampOnly.checked && !!this.media && Number.isFinite(this.media.currentTime);
    this.playhead.hidden = !show;
    if (show) this.playhead.textContent = formatDuration(this.media.currentTime);
  }

  holdScroll(ms = 500) {
    this.scrollGuard = Math.max(this.scrollGuard || 0, performance.now() + ms);
  }

  scrollTo(element, { lookAhead = false } = {}) {
    if (!element) return;
    const target = element.closest?.('.thread.stack-collapsed') || element;
    const listRect = this.list.getBoundingClientRect();
    const visibleBottom = this.getVisibleBottom(listRect);
    const visibleHeight = Math.max(48, visibleBottom - listRect.top);
    const itemRect = target.getBoundingClientRect();
    const margin = 8;
    let next = this.list.scrollTop;
    if (lookAhead) {
      const container = element.closest?.('.thread') || target;
      let nextEl = container.nextElementSibling;
      if (!nextEl && container.parentElement?.classList?.contains('stack-group')) {
        nextEl = container.parentElement.nextElementSibling;
      }
      const nextRect = nextEl?.getBoundingClientRect();
      const nextHeight = nextRect && nextRect.height > 0 ? nextRect.height : 84;
      const maxReserve = Math.max(72, Math.floor(visibleHeight * 0.48));
      const reserveBottom = Math.min(Math.max(72, nextHeight + 10), maxReserve);
      if (itemRect.top < listRect.top + margin) {
        next += itemRect.top - listRect.top - margin;
      } else if (itemRect.bottom > visibleBottom - reserveBottom) {
        const deltaBottom = itemRect.bottom - (visibleBottom - reserveBottom);
        const maxDelta = Math.max(0, itemRect.top - (listRect.top + margin));
        next += Math.min(deltaBottom, maxDelta);
      } else {
        return;
      }
    } else if (itemRect.top < listRect.top + margin) {
      next += itemRect.top - listRect.top - margin;
    } else if (itemRect.bottom > visibleBottom - margin) {
      next += itemRect.height > visibleHeight - margin * 2
        ? itemRect.top - listRect.top - margin
        : itemRect.bottom - visibleBottom + margin;
    } else {
      return;
    }
    const max = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    const clamped = Math.max(0, Math.min(max, next));
    if (Math.abs(clamped - this.list.scrollTop) < 1) return;
    const animDuration = Math.max(100, Math.min(2000, Number(this.settings?.autoScrollDurationMs) || 500));
    if (lookAhead) {
      this.animateScrollTopTo(clamped, animDuration);
      return;
    }
    this.cancelAutoScrollAnimation();
    this.holdScroll(500);
    this.list.scrollTop = clamped;
    this.expectedScrollTop = this.list.scrollTop;
  }

  // Scrolls just enough downward so an expanded comment ("Read more") or opened reply thread
  // sits cleanly inside the unobstructed viewport, without pushing `anchorTopEl`'s top edge
  // past the top of `#comments` when the expanded content is taller than the viewport.
  revealElementInView(element, { anchorTopEl = element, smooth = true, durationMs = 280 } = {}) {
    if (!element || !this.list) return false;
    const listRect = this.list.getBoundingClientRect();
    const visibleBottom = this.getVisibleBottom(listRect);
    const margin = 8;
    const targetRect = element.getBoundingClientRect();
    const anchorRect = (anchorTopEl || element).getBoundingClientRect();
    if (!targetRect || targetRect.height <= 0) return false;
    const overflowBottom = targetRect.bottom - (visibleBottom - margin);
    if (overflowBottom <= 1) return false;
    const maxPushUp = Math.max(0, anchorRect.top - (listRect.top + margin));
    const delta = Math.min(overflowBottom, maxPushUp);
    if (delta < 1) return false;
    const maxScroll = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    const clamped = Math.max(0, Math.min(maxScroll, this.list.scrollTop + delta));
    if (Math.abs(clamped - this.list.scrollTop) < 1) return false;
    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (smooth && !reducedMotion && typeof requestAnimationFrame === 'function') {
      this.animateScrollTopTo(clamped, durationMs);
      return true;
    }
    this.cancelAutoScrollAnimation();
    this.holdScroll(500);
    this.list.scrollTop = clamped;
    this.expectedScrollTop = this.list.scrollTop;
    return true;
  }

  // Smoothly eases scrollTop via requestAnimationFrame using cubic-bezier(0.40, 0.00, 0.20, 1.00)
  // without promoting #comments-inner to a GPU transform layer (which corrupts hit-testing on tall
  // lists and causes pointerdown cancellation jumps that drop Read more clicks).
  animateScrollTopTo(targetTop, durationMs = 500) {
    this.cancelAutoScrollAnimation();
    const max = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    const startTop = this.list.scrollTop;
    const endTop = Math.max(0, Math.min(max, targetTop));
    const delta = endTop - startTop;
    if (Math.abs(delta) < 1) {
      return Promise.resolve({ cancelled: false, deltaY: 0 });
    }
    if (typeof requestAnimationFrame !== 'function') {
      this.holdScroll(500);
      this.list.scrollTop = endTop;
      this.expectedScrollTop = this.list.scrollTop;
      return Promise.resolve({ cancelled: false, deltaY: this.list.scrollTop - startTop });
    }
    const animDuration = Math.max(100, Math.min(2000, Number(durationMs) || 500));
    this.holdScroll(animDuration + 250);
    return new Promise((resolve) => {
      const startTime = performance.now();
      let settled = false;
      const anim = {
        rafId: 0,
        cancel: () => {
          if (settled) return;
          settled = true;
          if (anim.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(anim.rafId);
          anim.rafId = 0;
          if (this.activeScrollAnim === anim) this.activeScrollAnim = null;
          resolve({ cancelled: true, deltaY: this.list.scrollTop - startTop });
        },
      };
      this.activeScrollAnim = anim;
      const step = (now) => {
        if (settled || this.activeScrollAnim !== anim) return;
        const elapsed = Math.max(0, now - startTime);
        const progress = Math.min(1, elapsed / animDuration);
        const eased = cubicBezierEase(progress, 0.4, 0, 0.2, 1);
        const liveMax = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
        const nextTop = Math.max(0, Math.min(liveMax, startTop + delta * eased));
        this.holdScroll(250);
        this.list.scrollTop = nextTop;
        this.expectedScrollTop = this.list.scrollTop;
        if (progress >= 1) {
          settled = true;
          anim.rafId = 0;
          if (this.activeScrollAnim === anim) this.activeScrollAnim = null;
          resolve({ cancelled: false, deltaY: this.list.scrollTop - startTop });
          return;
        }
        anim.rafId = requestAnimationFrame(step);
      };
      anim.rafId = requestAnimationFrame(step);
    });
  }

  cancelAutoScrollAnimation() {
    const anim = this.activeScrollAnim;
    if (!anim) return;
    this.activeScrollAnim = null;
    try { anim.cancel(); } catch {}
  }

  measureRowVisibleWords(row, { viewportClip = false } = {}) {
    const rawText = row.text?.textContent || row.record?.text || '';
    const totalWords = Math.max(1, countWords(rawText));
    const isClamped = !!row.text?.classList?.contains('clamped')
      && row.text.clientHeight > 0
      && row.text.scrollHeight > row.text.clientHeight + 1;
    if (!isClamped && !viewportClip) return totalWords;
    const textRect = row.text?.getBoundingClientRect?.();
    if (!textRect || textRect.height <= 0) return totalWords;
    let clipTop = -Infinity;
    let clipBottom = textRect.bottom + 1;
    if (viewportClip) {
      const listRect = this.list.getBoundingClientRect();
      const visibleBottom = this.getVisibleBottom(listRect);
      clipTop = Math.max(textRect.top - 1, listRect.top - 1);
      clipBottom = Math.min(clipBottom, visibleBottom + 1);
    }
    const measured = countVisibleWordsInElement(row.text, {
      clipTop,
      clipBottom,
      fallbackText: rawText,
    });
    return Math.max(1, measured);
  }

  measureAutoScrollItems() {
    const items = [];
    for (const row of this.nodes.values()) {
      const rect = row.element.getBoundingClientRect();
      if (!rect || rect.height <= 0) continue;
      const visibleWords = this.measureRowVisibleWords(row, { viewportClip: false });
      items.push({ top: rect.top, bottom: rect.bottom, height: rect.height, words: visibleWords });
    }
    items.sort((a, b) => a.top - b.top);
    return items;
  }

  async stepOneCommentAutoScroll({ wpm = 200, durationMs = 500 } = {}) {
    if (!this.entry || !this.visible?.length) return { done: true, cancelled: false, pauseMs: 0 };
    this.cancelAutoScrollAnimation();
    this.checkAutoLoad();
    const listRect = this.list.getBoundingClientRect();
    const maxScrollTop = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    let plan = computeSteppedAutoScrollPlan({
      items: this.measureAutoScrollItems(),
      viewportTop: listRect.top,
      viewportBottom: listRect.bottom,
      scrollTop: this.list.scrollTop,
      maxScrollTop,
      wpm,
      durationMs,
      carryMs: this.autoScrollCarryMs || 0,
    });
    if (plan.done) {
      if (!this.checkAutoLoad()) return { done: true, cancelled: false, pauseMs: 0 };
      const retryMax = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
      plan = computeSteppedAutoScrollPlan({
        items: this.measureAutoScrollItems(),
        viewportTop: listRect.top,
        viewportBottom: listRect.bottom,
        scrollTop: this.list.scrollTop,
        maxScrollTop: retryMax,
        wpm,
        durationMs,
        carryMs: this.autoScrollCarryMs || 0,
      });
      if (plan.done) return { done: true, cancelled: false, pauseMs: 0 };
    }
    this.autoScrollCarryMs = plan.carryMs;
    const beforeTop = this.list.scrollTop;
    const liveMax = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    const targetTop = Math.min(liveMax, beforeTop + plan.deltaY);
    if (targetTop - beforeTop <= 0.5) return { done: true, cancelled: false, pauseMs: 0 };

    const animDuration = Math.max(100, Math.min(2000, Number(durationMs) || 500));
    const animResult = await this.animateScrollTopTo(targetTop, animDuration);
    if (animResult.cancelled) return { done: false, cancelled: true, pauseMs: 0 };
    this.checkAutoLoad();
    return {
      done: false,
      cancelled: false,
      deltaY: animResult.deltaY,
      pauseMs: plan.pauseMs,
      bundledCount: plan.bundledCount,
      chunked: plan.chunked,
    };
  }

  reset(key) {
    this.activeTimers ||= new Map();
    this.cancelAutoScrollAnimation();
    this.clearHighlight();
    this.clearFocused();
    this.clearNewCommentState();
    const defaultMode = this.settings?.defaultViewMode;
    const wantTs = defaultMode === 'timestamps' && !!key && key.startsWith('video:');
    const defaultFeedSort = defaultMode === 'newest' ? 'newest' : 'top';
    Object.assign(this, {
      key, records: [], byId: new Map(), threads: [], owners: new Map(), visible: [], timeline: [], syncTimeline: [],
      query: '', searchMode: this.settings?.defaultSearchMode === 'exact' ? 'exact' : (this.settings?.defaultSearchMode === 'semantic' && this.settings?.semanticSearchEnabled ? 'semantic' : 'fuzzy'), isRegex: false,
      filters: defaultFilters(), sort: 'likes', sortPinned: false, feedSort: defaultFeedSort, regexHitIds: null, semanticScores: null,
      matchInfo: new Map(), datasetStats: null, lastDiagnosis: null, highlightRegex: null, highlightKey: '',
      media: null, active: new Map(), lastHighlightedId: null, focused: null, focusedTimer: null, jumpReply: null,
      first: 0, last: PAGE_SIZE, entry: null, scrollGuard: 0, expectedScrollTop: null,
      isStreaming: false, autoScrollCarryMs: 0,
      avatars: null, avatarLoader: null, avatarLoadPromise: null, avatarLoadSeq: (this.avatarLoadSeq || 0) + 1,
    });
    this.expanded = new Map();
    this.expandedStacks = new Set();
    this.full = new Set();
    this.fullThreads = new Set();
    this.completedReplyParents = new Set();
    this.loadingReplyParents = new Set();
    this.pendingRevealReplyParent = null;
    this.modeScrollState = new Map();
    this.seenIds = new Set();
    this.newCommentIds = new Set();
    this.scrollMarkerIds = new Set();
    this.newClearTimers = new Map();
    this.nodes = new Map();
    this.timestampOnly.checked = wantTs;
    this.setFollow(wantTs);
    this.updatePlayhead();
    this.follow.disabled = true;
    this.setScale(this.settings.fontScale);
    this.count.textContent = '';
    this.inner.replaceChildren();
    this.onFilterChange?.({
      total: 0, matchedThreads: 0, matchedRecords: 0, diagnosis: null,
      effectiveSort: 'likes', feedSort: this.feedSort, viewMode: this.getViewMode(),
      hasQuery: false, hasFilters: false, stats: null,
    });
  }

  clearNewCommentState() {
    if (this.newClearTimers) {
      for (const timer of this.newClearTimers.values()) clearTimeout(timer);
      this.newClearTimers.clear();
    }
    this.seenIds?.clear?.();
    this.newCommentIds?.clear?.();
    this.scrollMarkerIds?.clear?.();
    this.updateNewScrollbarMarkers();
  }

  clearNewBadge(id) {
    if (!id) return;
    const timer = this.newClearTimers?.get(id);
    if (timer) {
      clearTimeout(timer);
      this.newClearTimers.delete(id);
    }
    this.newCommentIds?.delete(id);
    this.scrollMarkerIds?.delete(id);
    this.seenIds?.add(id);
    const row = this.nodes?.get(id);
    if (row) {
      row.element?.classList?.remove('is-new-comment');
      if (row.newBadge) {
        row.newBadge.remove?.();
        row.newBadge = null;
      }
    }
    this.updateNewScrollbarMarkers();
  }

  jumpToNewComment(id) {
    if (!id || !this.visible?.length) return false;
    const threadsOf = (item) => (item.kind === 'stack' ? item.threads : [item.thread]);
    const root = this.owners.get(id) || id;
    const index = this.visible.findIndex((item) => threadsOf(item).some((t) => t.root.id === root));
    if (index < 0) return false;
    this.setFollow(false);
    if (index < this.first || index >= this.last) {
      this.first = Math.max(0, index - 8);
      this.last = Math.min(this.visible.length, Math.max(this.first + PAGE_SIZE, index + 4));
      this.render(false);
    }
    const el = this.nodes.get(id)?.element;
    if (!el) return false;
    this.scrollTo(el, { lookAhead: false });
    this.markVisibleAsSeen();
    this.updateNewScrollbarMarkers();
    return true;
  }

  updateNewScrollbarMarkers() {
    const rail = this.scrollMarkers;
    if (!rail) return;
    if (!this.entry || !this.visible?.length || !this.scrollMarkerIds?.size) {
      rail.replaceChildren();
      rail.hidden = true;
      return;
    }
    const listRect = this.list.getBoundingClientRect();
    const clientHeight = Number(this.list.clientHeight) || listRect?.height || 0;
    const scrollHeight = Number(this.list.scrollHeight) || 0;
    const isScrollable = scrollHeight > clientHeight + 2 || this.first > 0 || this.last < this.visible.length;
    if (!isScrollable) {
      rail.replaceChildren();
      rail.hidden = true;
      return;
    }
    const total = this.visible.length;
    const first = Math.max(0, Number(this.first) || 0);
    const last = Math.max(first, Math.min(total, Number(this.last) || total));
    const hasDomGeometry = listRect && listRect.height > 0 && scrollHeight > 0;
    const rawItems = [];
    for (let i = 0; i < total; i++) {
      const item = this.visible[i];
      const root = item?.kind === 'stack' ? item.threads?.[0]?.root : item?.thread?.root;
      if (!root?.id || !this.scrollMarkerIds.has(root.id) || !this.newCommentIds?.has(root.id)) continue;
      let ratio;
      const row = this.nodes?.get(root.id);
      if (hasDomGeometry && row?.element) {
        const elRect = row.element.getBoundingClientRect();
        if (elRect && elRect.height > 0) {
          const contentCenterY = (Number(this.list.scrollTop) || 0) + (elRect.top - listRect.top) + elRect.height / 2;
          ratio = contentCenterY / scrollHeight;
        }
      }
      if (!Number.isFinite(ratio)) {
        if (i < first) {
          ratio = 0.008 + (i / Math.max(1, first)) * 0.012;
        } else if (i >= last) {
          ratio = 0.98 + ((i - last) / Math.max(1, total - last)) * 0.012;
        } else {
          ratio = (i - first + 0.5) / Math.max(1, last - first);
        }
      }
      rawItems.push({ id: root.id, ratio });
    }
    const markers = computeNewScrollbarMarkers({
      items: rawItems,
      trackHeight: clientHeight || 300,
      minGapPx: 5,
    });
    if (!markers.length) {
      rail.replaceChildren();
      rail.hidden = true;
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const marker of markers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = marker.count > 1 ? 'new-scroll-marker is-cluster' : 'new-scroll-marker';
      btn.dataset.commentId = marker.commentId;
      btn.dataset.count = String(marker.count);
      btn.style.top = (marker.ratio * 100).toFixed(2) + '%';
      const label = marker.count === 1
        ? '1 new comment'
        : marker.count.toLocaleString() + ' new comments';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.jumpToNewComment(marker.commentId);
      });
      fragment.append(btn);
    }
    rail.replaceChildren(fragment);
    rail.hidden = false;
  }

  markVisibleAsSeen({ scheduleNewClear = true } = {}) {
    if (!this.list || !this.nodes?.size) return;
    const listRect = this.list.getBoundingClientRect();
    if (!listRect || listRect.height <= 0) return;
    const visibleBottom = this.getVisibleBottom(listRect);
    for (const [id, row] of this.nodes.entries()) {
      if (row.record?.parent) continue;
      const rect = row.element.getBoundingClientRect();
      if (!rect || rect.height <= 0) continue;
      if (rect.bottom > listRect.top + 8 && rect.top < visibleBottom - 8) {
        if (this.newCommentIds?.has(id)) {
          if (scheduleNewClear && !this.newClearTimers.has(id)) {
            const timer = setTimeout(() => this.clearNewBadge(id), 3500);
            this.newClearTimers.set(id, timer);
          }
        } else {
          this.seenIds?.add(id);
        }
      }
    }
  }

  attachAvatarImage(avatarEl, avatarUrl) {
    if (!avatarEl || !avatarUrl || avatarEl.querySelector?.('img')) return;
    const image = document.createElement('img');
    image.referrerPolicy = 'no-referrer';
    image.alt = '';
    image.loading = 'lazy';
    image.src = avatarUrl;
    image.addEventListener('error', () => image.remove(), { once: true });
    avatarEl.append(image);
  }

  requestLazyAvatars() {
    if (this.avatars || !this.avatarLoader || this.avatarLoadPromise) return;
    const seq = this.avatarLoadSeq;
    const loader = this.avatarLoader;
    this.avatarLoadPromise = Promise.resolve()
      .then(() => loader())
      .then((map) => {
        if (seq !== this.avatarLoadSeq) return;
        this.avatars = map && typeof map === 'object' ? map : Object.create(null);
        this.hydrateRenderedAvatars();
      })
      .catch(() => {
        if (seq === this.avatarLoadSeq) this.avatarLoadPromise = null;
      });
  }

  hydrateRenderedAvatars() {
    if (!this.avatars || !this.nodes?.size) return;
    for (const row of this.nodes.values()) {
      if (!row.avatarEl || row.avatarHydrated) continue;
      const url = YTCT.resolveCommentAvatar ? YTCT.resolveCommentAvatar(row.record, this.avatars) : '';
      if (url) {
        this.attachAvatarImage(row.avatarEl, url);
        row.avatarHydrated = true;
      }
    }
  }

  load(entry, { streaming = false, completedReplyParents = null, preserveScroll = false, markNewComments = false, markScrollbarMarkers = null, loadAvatars = null } = {}) {
    if (!streaming && !this.isStreaming && this.entry === entry) return;
    const hadEntry = !!this.entry && this.records.length > 0;
    const wasStreaming = this.isStreaming;
    const prevExportedAt = this.entry?.snapshot?.exportedAt || '';
    const nextExportedAt = entry?.snapshot?.exportedAt || '';
    const keepPosition = hadEntry && (preserveScroll || streaming || wasStreaming);
    const prevVisibleIds = keepPosition ? new Set(visibleRootIds(this.visible)) : null;
    let anchorId = null;
    let anchorBeforeTop = null;
    if (keepPosition) {
      // Snapshot currently visible comments as seen before merging new arrivals.
      this.markVisibleAsSeen({ scheduleNewClear: false });
      const listRect = this.list.getBoundingClientRect();
      const visibleBottom = this.getVisibleBottom(listRect);
      for (const [id, row] of this.nodes.entries()) {
        if (row.record?.parent) continue;
        const rect = row.element.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.bottom > listRect.top + 4 && rect.top < visibleBottom) {
          anchorId = id;
          anchorBeforeTop = rect.top;
          break;
        }
      }
    }
    this.isStreaming = !!streaming;
    if (entry?.snapshot?.avatars && typeof entry.snapshot.avatars === 'object') {
      this.avatars = entry.snapshot.avatars;
      this.avatarLoader = null;
      this.avatarLoadPromise = null;
    } else if (typeof loadAvatars === 'function') {
      if (!streaming && (!wasStreaming || prevExportedAt !== nextExportedAt)) {
        this.avatarLoadSeq = (this.avatarLoadSeq || 0) + 1;
        this.avatars = null;
        this.avatarLoadPromise = null;
      }
      this.avatarLoader = loadAvatars;
    } else if (!streaming) {
      this.avatarLoadSeq = (this.avatarLoadSeq || 0) + 1;
      this.avatars = null;
      this.avatarLoader = null;
      this.avatarLoadPromise = null;
    }
    if (completedReplyParents) {
      for (const pid of completedReplyParents) {
        if (pid) {
          this.completedReplyParents.add(pid);
          this.loadingReplyParents.delete(pid);
        }
      }
    }
    if (!this.isStreaming) {
      this.loadingReplyParents.clear();
    }
    this.entry = entry;
    this.duration = entry?.snapshot?.metadata?.lengthSeconds || this.media?.duration;
    this.records = entry ? YTCT.commentsFromExport(entry).map((record) => ({
      ...record, text: String(record.text || '').replace(/\r\n?/g, '\n'),
      timestamps: this.key.startsWith('video:') ? commentTimestamps(String(record.text || ''), this.duration) : [],
    })) : [];
    this.byId = new Map(this.records.map((record) => [record.id, record]));
    const { owners, threads } = commentThreads(this.records);
    this.owners = owners;
    this.threads = threads;
    if (this.loadingReplyParents.size) {
      for (const thread of this.threads) {
        if (thread.replies.length > 0) this.loadingReplyParents.delete(thread.root.id);
      }
    }
    this.timeline = timelineFor(this.records);
    this.datasetStats = computeDatasetStats(
      this.threads,
      entry?.snapshot?.metadata || null,
      !entry?.snapshot && !!entry?.markdown,
      parseLikes,
    );
    if (this.timestampOnly.checked) this.follow.disabled = !this.timeline.length;
    if (!this.timeline.length) this.setFollow(false);
    const hasAnchor = !!(anchorId && anchorBeforeTop !== null);
    const shouldMarkNew = keepPosition && markNewComments && !streaming && !wasStreaming;
    const shouldMarkScrollbar = markScrollbarMarkers !== null
      ? !!markScrollbarMarkers
      : shouldMarkNew;
    this.filter({
      preserveScroll: keepPosition,
      anchorId,
      markNewComments: shouldMarkNew,
      markScrollbarMarkers: shouldMarkScrollbar,
      prevVisibleIds,
      skipSeenMark: hasAnchor,
    });
    if (hasAnchor) {
      const afterEl = this.nodes.get(anchorId)?.element;
      if (afterEl) {
        const delta = afterEl.getBoundingClientRect().top - anchorBeforeTop;
        if (Math.abs(delta) >= 1) {
          this.holdScroll();
          this.list.scrollTop = Math.max(0, this.list.scrollTop + delta);
          this.expectedScrollTop = this.list.scrollTop;
        }
      }
      this.markVisibleAsSeen();
      this.updateNewScrollbarMarkers();
    }
    if (this.pendingRevealReplyParent) {
      const pid = this.pendingRevealReplyParent;
      const parentEl = this.nodes.get(pid)?.element;
      const threadEl = parentEl?.closest?.('.thread') || null;
      if (threadEl && threadEl.querySelector?.('.reply-list')) {
        this.pendingRevealReplyParent = null;
        this.revealElementInView(threadEl, { anchorTopEl: parentEl || threadEl, smooth: true });
      } else if (!this.isStreaming || this.completedReplyParents.has(pid)) {
        this.pendingRevealReplyParent = null;
      }
    }
  }

  getViewMode() {
    return this.timestampOnly.checked ? 'timestamps' : this.feedSort;
  }

  saveModeScroll(mode = this.getViewMode()) {
    if (!mode || !this.entry) return;
    if (this.query.trim() || countActiveFilters(this.filters || defaultFilters()) > 0) return;
    this.modeScrollState.set(mode, {
      scrollTop: Math.max(0, Number(this.list?.scrollTop) || 0),
      first: Math.max(0, Number(this.first) || 0),
      last: Math.max(PAGE_SIZE, Number(this.last) || PAGE_SIZE),
    });
  }

  setViewMode(nextMode) {
    const normalized = nextMode === 'timestamps' && this.key.startsWith('video:')
      ? 'timestamps'
      : nextMode === 'newest' ? 'newest' : 'top';
    const wantTs = normalized === 'timestamps';
    const nextFeed = wantTs ? this.feedSort : normalized;
    if (this.timestampOnly.checked === wantTs && this.feedSort === nextFeed) return;
    const prevMode = this.getViewMode();
    this.cancelAutoScrollAnimation();
    this.saveModeScroll(prevMode);
    this.timestampOnly.checked = wantTs;
    this.feedSort = nextFeed;
    this.setFollow(wantTs);
    this.updatePlayhead();
    this.filter({ restoreState: this.modeScrollState.get(this.getViewMode()) || null });
  }

  setFeedSort(next) {
    const sort = next === 'newest' ? 'newest' : 'top';
    if (this.feedSort === sort) return;
    const prevMode = this.getViewMode();
    this.cancelAutoScrollAnimation();
    if (!this.timestampOnly.checked) this.saveModeScroll(prevMode);
    this.feedSort = sort;
    this.filter({
      restoreState: !this.timestampOnly.checked ? (this.modeScrollState.get(this.getViewMode()) || null) : null,
    });
  }

  setQuery(query) {
    const next = String(query || '').trim();
    if (this.query === next) return;
    this.query = next;
    this.sortPinned = false;
    this.regexHitIds = null;
    if (next) this.setFollow(false);
    this.filter();
  }

  setSearchState(partial = {}, { preserveScroll = false, markNewComments = false, markScrollbarMarkers = null } = {}) {
    const keepPosition = !!preserveScroll && !!this.entry && this.records.length > 0;
    const prevVisibleIds = keepPosition ? new Set(visibleRootIds(this.visible)) : null;
    let anchorId = null;
    let anchorBeforeTop = null;
    if (keepPosition) {
      this.markVisibleAsSeen({ scheduleNewClear: false });
      const listRect = this.list.getBoundingClientRect();
      const visibleBottom = this.getVisibleBottom(listRect);
      for (const [id, row] of this.nodes.entries()) {
        if (row.record?.parent) continue;
        const rect = row.element.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.bottom > listRect.top + 4 && rect.top < visibleBottom) {
          anchorId = id;
          anchorBeforeTop = rect.top;
          break;
        }
      }
    }
    if ('query' in partial) this.query = String(partial.query || '').trim();
    if ('searchMode' in partial) this.searchMode = partial.searchMode;
    if ('isRegex' in partial) this.isRegex = !!partial.isRegex;
    if ('filters' in partial) this.filters = { ...defaultFilters(), ...partial.filters };
    if ('sort' in partial) this.sort = partial.sort === 'relevance' ? 'relevance' : 'likes';
    if ('sortPinned' in partial) this.sortPinned = !!partial.sortPinned;
    if ('regexHitIds' in partial) this.regexHitIds = partial.regexHitIds;
    if ('semanticScores' in partial) this.semanticScores = partial.semanticScores;
    if (this.query) this.setFollow(false);
    const hasAnchor = !!(anchorId && anchorBeforeTop !== null);
    const shouldMarkNew = keepPosition && !!markNewComments && !this.isStreaming;
    const shouldMarkScrollbar = markScrollbarMarkers !== null ? !!markScrollbarMarkers : shouldMarkNew;
    this.filter({
      preserveScroll: keepPosition,
      anchorId,
      markNewComments: shouldMarkNew,
      markScrollbarMarkers: shouldMarkScrollbar,
      prevVisibleIds,
      skipSeenMark: hasAnchor,
    });
    if (hasAnchor) {
      const afterEl = this.nodes.get(anchorId)?.element;
      if (afterEl) {
        const delta = afterEl.getBoundingClientRect().top - anchorBeforeTop;
        if (Math.abs(delta) >= 1) {
          this.holdScroll();
          this.list.scrollTop = Math.max(0, this.list.scrollTop + delta);
          this.expectedScrollTop = this.list.scrollTop;
        }
      }
      this.markVisibleAsSeen();
      this.updateNewScrollbarMarkers();
    }
  }

  getCandidateRecords() {
    const timestamped = this.timestampOnly.checked;
    const out = [];
    for (const thread of this.threads) {
      if (!threadPassesThreadFilters(thread, this.filters, this.datasetStats)) continue;
      for (const rec of [thread.root, ...thread.replies]) {
        if (timestamped && !rec.timestamps.length) continue;
        if (!recordPassesFilters(rec, this.filters, this.datasetStats, parseLikes)) continue;
        out.push({ id: rec.id, blob: rec.text + '\n@' + rec.author, text: rec.text });
      }
    }
    return out;
  }

  getAllIndexableRecords() {
    return this.records.map((rec) => ({ id: rec.id, text: (rec.author ? '@' + rec.author + ': ' : '') + rec.text }));
  }

  getDatasetStats() {
    return this.datasetStats;
  }

  setSettings(settings) {
    const previous = this.settings;
    this.settings = settings;
    this.setScale(settings.fontScale);
    if (this.timestampOnly.checked && (previous.stackComments !== settings.stackComments || previous.stackWindow !== settings.stackWindow)) {
      this.filter();
    } else {
      this.render();
      this.tick(this.media, true);
    }
  }

  setScale(percent) {
    const scale = Math.min(160, Math.max(70, Number(percent) || 100)) / 100;
    document.documentElement.style.setProperty('--ui-scale', String(scale));
    if (this.nodes?.size) this.syncReadMore();
    this.updateNewScrollbarMarkers();
  }

  setFollow(enabled) {
    const changed = this.following !== enabled;
    this.following = enabled;
    if (!enabled) {
      this.clearHighlight();
      this.jumpReply = null;
      if (changed) this.updateMarks();
    }
    if (this.timestampOnly.checked) {
      this.follow.textContent = enabled ? 'Synced to video' : 'Sync to video time';
      this.follow.setAttribute('aria-pressed', String(enabled));
      this.follow.disabled = !this.timeline.length;
    }
    if (changed) this.onFollowChange?.(enabled);
  }

  clearFocused() {
    if (this.focusedTimer) {
      clearTimeout(this.focusedTimer);
      this.focusedTimer = null;
    }
    this.focused = null;
  }

  setFocusedComment(id) {
    this.clearFocused();
    if (!id) return;
    const rawAfter = Number(this.settings?.highlightAfter);
    const afterSec = Number.isFinite(rawAfter) && rawAfter >= 0 ? rawAfter : 3;
    if (afterSec <= 0) return;
    this.focused = id;
    this.focusedTimer = setTimeout(() => {
      this.focusedTimer = null;
      if (this.focused === id) {
        this.focused = null;
        this.updateMarks();
      }
    }, Math.round(afterSec * 1000));
  }

  clearHighlight() {
    if (this.activeTimers) {
      for (const timer of this.activeTimers.values()) clearTimeout(timer);
      this.activeTimers.clear();
    }
    this.active = new Map();
    this.lastHighlightedId = null;
  }

  filter({ preserveScroll = false, restoreState = null, anchorId = null, markNewComments = false, markScrollbarMarkers = false, prevVisibleIds = null, skipSeenMark = false } = {}) {
    if (!preserveScroll) {
      this.cancelAutoScrollAnimation();
      this.clearHighlight();
      this.fullThreads = new Set();
    }
    const q = this.query.trim();
    const qLow = q.toLocaleLowerCase();
    const timestamped = this.timestampOnly.checked;
    const filters = this.filters || defaultFilters();
    const hasFilters = countActiveFilters(filters) > 0;
    const stats = this.datasetStats;
    this.lastDiagnosis = diagnoseFilters(filters, stats);
    this.matchInfo = new Map();
    this.highlightRegex = q ? buildHighlightRegex(q, this.isRegex) : null;
    this.highlightKey = q ? (this.isRegex ? 're:' : 'q:') + q : '';

    // Stage 1: Evaluate structured filters (and timestamped-only) before text search.
    const survivingThreads = [];
    const survivingRecords = [];
    for (const thread of this.threads) {
      if (!threadPassesThreadFilters(thread, filters, stats)) continue;
      const rootPass = (!timestamped || thread.root.timestamps.length > 0)
        && recordPassesFilters(thread.root, filters, stats, parseLikes);
      const passedReplies = thread.replies.filter((reply) =>
        (!timestamped || reply.timestamps.length > 0)
        && recordPassesFilters(reply, filters, stats, parseLikes));
      // Timestamped-only mode without filters/query keeps all replies under a timestamped root.
      const keepAllReplies = !q && !hasFilters && timestamped && rootPass;
      if (!rootPass && !passedReplies.length) continue;
      survivingThreads.push({
        thread,
        rootPass,
        replies: keepAllReplies ? thread.replies : (hasFilters || q || timestamped ? passedReplies : thread.replies),
      });
      if (rootPass) survivingRecords.push(thread.root);
      for (const reply of passedReplies) survivingRecords.push(reply);
    }

    // Stage 2: Text matching on surviving candidates.
    if (q) {
      if (this.isRegex) {
        if (this.regexHitIds instanceof Set) {
          for (const rec of survivingRecords) {
            if (this.regexHitIds.has(rec.id)) {
              this.matchInfo.set(rec.id, { score: 1, matchType: 'regex', semanticPct: 0 });
            }
          }
        } else {
          const checked = validateRegex(q);
          if (checked.ok && checked.regex) {
            for (const rec of survivingRecords) {
              if (checked.regex.test(rec.text + '\n@' + rec.author)) {
                this.matchInfo.set(rec.id, { score: 1, matchType: 'regex', semanticPct: 0 });
              }
            }
          }
        }
      } else if (this.searchMode === 'exact') {
        for (const rec of survivingRecords) {
          if ((rec.text + '\n@' + rec.author).toLocaleLowerCase().includes(qLow)) {
            this.matchInfo.set(rec.id, { score: 1, matchType: 'exact', semanticPct: 0 });
          }
        }
      } else {
        const exactIds = [];
        const fuzzyScores = new Map();
        const likesById = new Map();
        for (const rec of survivingRecords) {
          const blob = rec.text + '\n@' + rec.author;
          likesById.set(rec.id, parseLikes(rec.likes));
          if (blob.toLocaleLowerCase().includes(qLow)) exactIds.push(rec.id);
          const fScore = fuzzyMatchScore(blob, q);
          if (fScore > 0) fuzzyScores.set(rec.id, fScore);
        }
        const semMap = this.searchMode === 'semantic' && this.semanticScores instanceof Map
          ? new Map(survivingRecords.filter((rec) => this.semanticScores.has(rec.id)).map((rec) => [rec.id, this.semanticScores.get(rec.id)]))
          : new Map();
        const minSemanticScore = semanticModelSpec(this.settings?.semanticModel).minScore;
        this.matchInfo = fuseSearchResults({ exactIds, fuzzyScores, semanticScores: semMap, likesById, minSemanticScore });
      }
    }

    // Stage 3: Build visible threads and sort.
    const entries = [];
    let matchedRecords = 0;
    for (const { thread, rootPass, replies: candidateReplies } of survivingThreads) {
      let rootMatch = rootPass;
      let replies = candidateReplies;
      let threadScore = 0;
      if (q) {
        rootMatch = rootPass && this.matchInfo.has(thread.root.id);
        replies = candidateReplies.filter((reply) => this.matchInfo.has(reply.id));
        if (!rootMatch && !replies.length) continue;
        if (rootMatch) {
          matchedRecords++;
          threadScore = Math.max(threadScore, this.matchInfo.get(thread.root.id)?.score || 0);
        }
        for (const reply of replies) {
          matchedRecords++;
          threadScore = Math.max(threadScore, this.matchInfo.get(reply.id)?.score || 0);
        }
      } else {
        if (rootMatch) matchedRecords++;
        matchedRecords += replies.length;
      }
      const expandForCreatorReply = !q && filters.creatorReplied && replies.some((r) =>
        isCreatorRecord(r, stats?.metadata, stats?.creatorHandle));
      const item = {
        ...thread,
        replies,
        allReplies: thread.replies,
        rootPass: rootMatch,
        matchedReplies: (!rootMatch && replies.length > 0) || expandForCreatorReply,
        searchScore: threadScore,
      };
      if (!timestamped) {
        entries.push({ kind: 'thread', thread: item, score: threadScore });
        continue;
      }
      const rootSeconds = thread.root.timestamps[0]?.seconds ?? null;
      let seconds = rootSeconds;
      if (seconds === null) {
        const all = [];
        for (const record of [thread.root, ...replies]) for (const hit of record.timestamps) all.push(hit.seconds);
        seconds = all.length ? Math.min(...all) : null;
      }
      if (seconds === null) continue;
      entries.push({ kind: 'thread', thread: item, seconds, stackable: rootSeconds !== null, score: threadScore });
    }

    const effectiveSort = q && !timestamped && !this.sortPinned ? 'relevance' : (q && !timestamped ? this.sort : 'likes');
    if (!timestamped) {
      if (effectiveSort === 'relevance' && q) {
        entries.sort((a, b) => b.score - a.score
          || likesOf(b.thread) - likesOf(a.thread)
          || String(a.thread.root.id).localeCompare(String(b.thread.root.id)));
      } else if (!q && this.feedSort === 'newest') {
        entries.sort((a, b) => parsePublishedAgeSeconds(a.thread.root.published) - parsePublishedAgeSeconds(b.thread.root.published)
          || ((Number.isFinite(a.thread.root.seq) ? a.thread.root.seq : Number.POSITIVE_INFINITY)
            - (Number.isFinite(b.thread.root.seq) ? b.thread.root.seq : Number.POSITIVE_INFINITY))
          || likesOf(b.thread) - likesOf(a.thread)
          || String(a.thread.root.id).localeCompare(String(b.thread.root.id)));
      } else {
        entries.sort((a, b) => likesOf(b.thread) - likesOf(a.thread)
          || ((Number.isFinite(a.thread.root.seq) ? a.thread.root.seq : Number.POSITIVE_INFINITY)
            - (Number.isFinite(b.thread.root.seq) ? b.thread.root.seq : Number.POSITIVE_INFINITY))
          || String(a.thread.root.id).localeCompare(String(b.thread.root.id)));
      }
      this.visible = entries;
    } else {
      entries.sort((a, b) => a.seconds - b.seconds
        || likesOf(b.thread) - likesOf(a.thread)
        || String(a.thread.root.id).localeCompare(String(b.thread.root.id)));
      if (this.settings.stackComments === false) {
        this.visible = entries.map((entry) => ({ kind: 'thread', thread: entry.thread }));
      } else {
        const windowSeconds = Math.max(0, Number(this.settings.stackWindow) || 0);
        const groups = [];
        for (const entry of entries) {
          if (!entry.stackable) {
            groups.push(entry);
            continue;
          }
          const last = groups[groups.length - 1];
          if (last?.kind === 'stack' && entry.seconds - last.anchor <= windowSeconds) last.threads.push(entry.thread);
          else groups.push({ kind: 'stack', anchor: entry.seconds, threads: [entry.thread] });
        }
        this.visible = groups.map((group) => {
          if (group.kind !== 'stack') return group;
          const threads = [...group.threads].sort((a, b) => likesOf(b) - likesOf(a)
            || String(a.root.id).localeCompare(String(b.root.id)));
          if (threads.length === 1) return { kind: 'thread', thread: threads[0] };
          return {
            kind: 'stack',
            key: 'stack:' + threads.map((thread) => thread.root.id).sort().join('|'),
            anchor: group.anchor,
            threads,
          };
        });
      }
    }

    const syncRecords = [];
    for (const item of this.visible) {
      // For timestamp stacks, only track the front comment; ignore comments stacked behind it.
      const thread = item.kind === 'stack' ? item.threads[0] : item.thread;
      syncRecords.push(thread.root, ...thread.replies);
    }
    this.syncTimeline = timelineFor(syncRecords);

    if (markNewComments && prevVisibleIds?.size) {
      const nextVisibleIds = visibleRootIds(this.visible);
      const newlyMarked = classifyNewCommentMarks({
        visibleIds: nextVisibleIds,
        prevIds: prevVisibleIds,
        seenIds: this.seenIds,
        existingNewIds: this.newCommentIds,
      });
      for (const id of newlyMarked) {
        this.newCommentIds.add(id);
        if (markScrollbarMarkers) this.scrollMarkerIds.add(id);
      }
    }

    const count = (!q && !timestamped && !hasFilters) ? this.records.length : matchedRecords;
    this.count.textContent = this.entry ? count.toLocaleString() : '';
    const canRestore = !preserveScroll && !!restoreState && !q && !hasFilters;
    if (preserveScroll) {
      this.first = Math.max(0, Math.min(this.first, Math.max(0, this.visible.length - PAGE_SIZE)));
      this.last = Math.min(this.visible.length, Math.max(this.last, this.first + PAGE_SIZE));
      if (anchorId) {
        const threadsOf = (item) => (item.kind === 'stack' ? item.threads : [item.thread]);
        const anchorRoot = this.owners.get(anchorId) || anchorId;
        const anchorIdx = this.visible.findIndex((item) => threadsOf(item).some((t) => t.root.id === anchorRoot));
        if (anchorIdx >= 0) {
          if (anchorIdx < this.first) {
            this.first = Math.max(0, anchorIdx - 4);
            this.last = Math.min(this.visible.length, Math.max(this.last, this.first + PAGE_SIZE));
          } else if (anchorIdx >= this.last) {
            this.last = Math.min(this.visible.length, anchorIdx + PAGE_SIZE);
            if (this.last - this.first > PAGE_SIZE * 4 && anchorIdx > PAGE_SIZE) {
              this.first = Math.max(0, anchorIdx - Math.floor(PAGE_SIZE / 2));
            }
          }
        }
      }
      this.render(true, { skipSeenMark });
    } else if (canRestore) {
      const savedFirst = Math.max(0, Number(restoreState.first) || 0);
      const savedLast = Math.max(PAGE_SIZE, Number(restoreState.last) || PAGE_SIZE);
      this.first = Math.max(0, Math.min(savedFirst, Math.max(0, this.visible.length - PAGE_SIZE)));
      this.last = Math.min(this.visible.length, Math.max(savedLast, this.first + PAGE_SIZE));
      this.filteredExpanded = new Map();
      this.expandedStacks = new Set();
      this.holdScroll();
      this.render(false);
      const rawTop = Math.max(0, Number(restoreState.scrollTop) || 0);
      const scrollHeight = Number(this.list.scrollHeight) || 0;
      const clientHeight = Number(this.list.clientHeight) || 0;
      const hasLayout = scrollHeight > 0 || clientHeight > 0;
      const targetTop = hasLayout ? Math.min(rawTop, Math.max(0, scrollHeight - clientHeight)) : rawTop;
      this.holdScroll();
      this.list.scrollTop = targetTop;
      this.expectedScrollTop = this.list.scrollTop;
    } else {
      this.first = 0;
      this.last = PAGE_SIZE;
      this.filteredExpanded = new Map();
      this.expandedStacks = new Set();
      this.holdScroll();
      this.list.scrollTop = 0;
      this.expectedScrollTop = this.list.scrollTop;
      this.render(false);
    }
    if (this.following) this.tick(this.media, true);
    this.onFilterChange?.({
      total: this.records.length,
      matchedThreads: this.visible.length,
      matchedRecords,
      diagnosis: this.lastDiagnosis,
      effectiveSort,
      feedSort: this.feedSort,
      viewMode: this.getViewMode(),
      hasQuery: !!q,
      hasFilters,
      stats,
    });
  }

  pickTarget(ids) {
    if (!ids?.length) return null;
    const threadsOf = (item) => (item.kind === 'stack' ? item.threads : [item.thread]);
    let fallback = null;
    for (const id of ids) {
      const root = this.owners.get(id);
      const item = this.visible.find((entry) => threadsOf(entry).some((thread) => thread.root.id === root));
      if (!item) continue;
      const topId = item.kind === 'stack' ? item.threads[0].root.id : item.thread.root.id;
      if (id === topId) return id;
      fallback ||= id;
    }
    return fallback;
  }

  jump(id, citation = true) {
    if (!this.byId.has(id)) return false;
    if (citation) {
      this.setFollow(false);
      this.full.add(id);
    }
    const root = this.owners.get(id);
    const threadsOf = (item) => (item.kind === 'stack' ? item.threads : [item.thread]);
    const findIndex = () => this.visible.findIndex((item) => threadsOf(item).some((thread) => thread.root.id === root));
    const clearNarrowing = () => {
      this.timestampOnly.checked = false;
      this.query = '';
      this.isRegex = false;
      this.filters = defaultFilters();
      this.regexHitIds = null;
      this.semanticScores = null;
      this.updatePlayhead();
      this.filter();
    };
    let index = findIndex();
    if (index < 0 && citation) {
      clearNarrowing();
      index = findIndex();
    }
    if (index < 0) return false;
    const lookAhead = !citation && this.timestampOnly.checked && this.following;
    const renderAt = (targetIndex) => {
      const item = this.visible[targetIndex];
      const matchThread = item ? threadsOf(item).find((thread) => thread.root.id === root) : null;
      let needsRender = false;
      if (citation && item.kind === 'stack' && item.threads[0].root.id !== root && !this.expandedStacks.has(item.key)) {
        // Reveal a cited comment hidden inside a timestamp stack.
        this.expandedStacks.add(item.key);
        needsRender = true;
      }
      if (id !== root && matchThread) {
        const hasActive = !!this.query || countActiveFilters(this.filters) > 0 || this.timestampOnly.checked;
        const inFilteredReplies = matchThread.replies.some((reply) => reply.id === id);
        if (!inFilteredReplies) {
          if (citation && hasActive && (matchThread.allReplies || []).some((reply) => reply.id === id)) {
            this.fullThreads.add(root);
            needsRender = true;
          } else if (!citation) {
            return false;
          }
        }
      }
      if (targetIndex < this.first || targetIndex >= this.last) {
        this.first = Math.max(0, targetIndex - 8);
        this.last = Math.min(this.visible.length, Math.max(this.first + PAGE_SIZE, targetIndex + 4));
        this.jumpReply = id === root ? null : id;
        this.render(false);
      } else if (needsRender || (id !== root && !this.nodes.has(id)) || citation) {
        this.jumpReply = id === root ? null : id;
        this.render();
      } else if (lookAhead && targetIndex >= this.last - 2 && this.last < this.visible.length) {
        this.loadMoreBottom(PAGE_SIZE);
      }
      return true;
    };
    if (!renderAt(index)) return false;
    if (!this.nodes.has(id) && citation) {
      clearNarrowing();
      index = findIndex();
      if (index < 0 || !renderAt(index)) return false;
    }
    const targetEl = this.nodes.get(id)?.element;
    if (!targetEl) return false;
    if (citation) this.setFocusedComment(id);
    this.updateMarks();
    this.scrollTo(targetEl, { lookAhead });
    return true;
  }

  scheduleCommentExpiry(id, endVideoTime, currentTime, rate, paused) {
    const existing = this.activeTimers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.activeTimers.delete(id);
    }
    if (paused) return;
    const remainingMs = Math.max(0, Math.round(((endVideoTime - currentTime) / rate) * 1000));
    const timer = setTimeout(() => {
      if (this.activeTimers.get(id) !== timer) return;
      this.activeTimers.delete(id);
      if (this.active.delete(id)) this.updateMarks();
    }, remainingMs + 25);
    this.activeTimers.set(id, timer);
  }

  tick(media, force = false) {
    this.media = media;
    this.updatePlayhead();
    if (!this.following) return;
    if (!media || !Number.isFinite(media.currentTime)) {
      if (this.active.size) {
        this.clearHighlight();
        this.updateMarks();
      }
      return;
    }
    const rate = Number.isFinite(media.playbackRate) && media.playbackRate > 0 ? media.playbackRate : 1;
    const before = this.settings.highlightBefore ?? 3;
    const after = this.settings.highlightAfter ?? 3;
    const next = activeTimestamps(this.syncTimeline, media.currentTime, before, after, rate);
    let changed = false;
    for (const id of [...this.active.keys()]) {
      if (!next.has(id)) {
        const timer = this.activeTimers.get(id);
        if (timer) clearTimeout(timer);
        this.activeTimers.delete(id);
        this.active.delete(id);
        changed = true;
      }
    }
    const newlyEntered = [];
    for (const [id, entry] of next.entries()) {
      if (!this.active.has(id)) {
        newlyEntered.push(id);
        changed = true;
      }
      this.active.set(id, entry.hit);
      this.scheduleCommentExpiry(id, entry.endVideoTime, media.currentTime, rate, !!media.paused);
    }
    if (newlyEntered.length) {
      const target = this.pickTarget(newlyEntered);
      if (target) {
        this.lastHighlightedId = target;
        this.jump(target, false);
        return;
      }
    } else if (force && next.size) {
      const target = this.pickTarget([...next.keys()]);
      if (target) {
        this.lastHighlightedId = target;
        this.jump(target, false);
        return;
      }
    }
    if (changed) this.updateMarks();
  }

  showEmpty(message) {
    this.cancelAutoScrollAnimation();
    if (!message) {
      this.inner.replaceChildren();
      return;
    }
    const label = document.createElement('p');
    label.className = 'empty';
    label.textContent = message;
    this.inner.replaceChildren(label);
  }

  render(preserve = true, { skipSeenMark = false } = {}) {
    const top = this.list.scrollTop;
    const fragment = document.createDocumentFragment();
    this.nodes.clear();
    if (!this.entry) {
      this.updateNewScrollbarMarkers();
      return;
    }
    if (!this.visible.length) {
      this.showEmpty(this.query ? 'No comments match this search.' : this.timestampOnly.checked ? 'No comments mention a timestamp.' : 'This export contains no comment records.');
      this.updateNewScrollbarMarkers();
      return;
    }
    for (const item of this.visible.slice(this.first, this.last)) {
      fragment.append(item.kind === 'stack' ? this.renderStack(item) : this.renderThread(item.thread));
    }
    this.holdScroll();
    this.inner.replaceChildren(fragment);
    if (preserve) this.list.scrollTop = top;
    this.expectedScrollTop = this.list.scrollTop;
    this.lastWidth = this.list.clientWidth || this.lastWidth;
    this.updateMarks();
    if (this.last < this.visible.length && this.list.clientHeight > 0
      && this.list.scrollHeight <= this.list.clientHeight + 200) {
      this.loadMoreBottom();
    }
    if (!skipSeenMark) this.markVisibleAsSeen();
    this.updateNewScrollbarMarkers();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.nodes?.size) this.syncReadMore();
        this.updateNewScrollbarMarkers();
      });
    }
  }

  // Keep the clicked top-level comment fixed in the viewport when replies open or stacks expand.
  renderKeeping(id) {
    const before = this.nodes.get(id)?.element.getBoundingClientRect().top;
    this.render();
    if (before == null) return;
    const element = this.nodes.get(id)?.element;
    if (!element) return;
    const delta = element.getBoundingClientRect().top - before;
    if (!delta) return;
    this.holdScroll();
    this.list.scrollTop += delta;
    this.expectedScrollTop = this.list.scrollTop;
  }

  renderStack(item) {
    const expanded = this.expandedStacks.has(item.key);
    if (!expanded) {
      return this.renderThread(item.threads[0], {
        stackRole: 'top', stackKey: item.key, stackExpanded: false, stackCount: item.threads.length,
      });
    }
    const group = document.createElement('div');
    group.className = 'stack-group';
    item.threads.forEach((thread, index) => {
      group.append(this.renderThread(thread, {
        stackRole: index === 0 ? 'top' : 'member', stackKey: item.key, stackExpanded: true, stackCount: item.threads.length,
      }));
    });
    return group;
  }

  renderThread({ root, replies, allReplies = replies, matchedReplies }, {
    stackRole = null, stackKey = null, stackExpanded = false, stackCount = 0,
  } = {}) {
    const thread = document.createElement('section');
    thread.className = 'thread';
    if (stackRole) thread.classList.add('stacked-thread');
    if (stackRole === 'top' && stackCount > 1 && !stackExpanded) {
      const depth = Math.min(3, stackCount - 1);
      thread.classList.add('stack-collapsed');
      thread.style.setProperty('--stack-depth', String(depth));
      for (let layer = 1; layer <= depth; layer++) {
        const card = document.createElement('span');
        card.className = 'stack-layer';
        card.style.setProperty('--layer', String(layer));
        card.setAttribute('aria-hidden', 'true');
        thread.append(card);
      }
    }
    const hasActive = !!this.query || countActiveFilters(this.filters) > 0 || this.timestampOnly.checked;
    const fullOpen = hasActive && this.fullThreads.has(root.id);
    const activeReplies = fullOpen ? allReplies : replies;
    const hasHiddenReplies = hasActive && allReplies.length > replies.length;
    const count = activeReplies.length;
    const expectedReplies = (!hasActive && this.isStreaming && !this.completedReplyParents.has(root.id))
      ? Math.max(count, parseLikes(root.replyCount))
      : count;
    const rawBatch = Number(this.settings.replyBatch);
    const loadAll = rawBatch === 0;
    const batch = loadAll ? Math.max(count, expectedReplies) : (rawBatch > 0 ? rawBatch : 10);
    const expansion = hasActive ? this.filteredExpanded : this.expanded;
    const expanded = fullOpen
      ? (expansion.get(root.id) ?? allReplies.length)
      : (expansion.get(root.id) ?? (matchedReplies ? batch : 0));
    const jumpIndex = this.jumpReply ? activeReplies.findIndex((reply) => reply.id === this.jumpReply) + 1 : 0;
    const visibleCount = Math.min(count, Math.max(expanded, jumpIndex));
    const amount = visibleCount && loadAll ? count : visibleCount;
    const rootRow = this.renderRecord(root, { stackRole, stackKey, stackExpanded, stackCount });
    if (expectedReplies > 0) {
      const loadingReplies = this.loadingReplyParents.has(root.id) && count === 0;
      const label = loadingReplies
        ? 'Loading replies…'
        : amount
          ? 'Hide replies'
          : expectedReplies.toLocaleString() + (expectedReplies === 1 ? ' reply' : ' replies');
      const toggle = button(label, 'text-button', () => {
        if (count === 0 && expectedReplies > 0 && this.isStreaming) {
          this.loadingReplyParents.add(root.id);
          this.pendingRevealReplyParent = root.id;
          expansion.set(root.id, batch || 10);
          this.onRequestReplies?.(root.id);
          this.renderKeeping(root.id);
          return;
        }
        const opening = !amount;
        if (amount) {
          expansion.set(root.id, 0);
          if (this.pendingRevealReplyParent === root.id) this.pendingRevealReplyParent = null;
          if (jumpIndex) this.jumpReply = null;
        } else {
          expansion.set(root.id, batch);
          if (this.isStreaming && !this.completedReplyParents.has(root.id) && count < expectedReplies) {
            this.onRequestReplies?.(root.id);
          }
        }
        this.renderKeeping(root.id);
        if (opening) {
          const parentEl = this.nodes.get(root.id)?.element;
          const threadEl = parentEl?.closest?.('.thread') || parentEl;
          if (threadEl) this.revealElementInView(threadEl, { anchorTopEl: parentEl || threadEl, smooth: true });
        }
      });
      toggle.classList.add('reply-toggle');
      toggle.disabled = loadingReplies;
      toggle.setAttribute('aria-expanded', String(!!amount));
      if (!loadingReplies) toggle.prepend(svg(amount ? 'm7 14 5-5 5 5' : 'm7 10 5 5 5-5'));
      rootRow.actions.append(toggle);
    }
    if (hasHiddenReplies) {
      const ctxLabel = fullOpen ? 'Matched only' : 'Full thread (' + (allReplies.length + 1).toLocaleString() + ')';
      const ctxBtn = button(ctxLabel, 'text-button thread-context-btn', () => {
        const openingFull = !this.fullThreads.has(root.id);
        if (!openingFull) {
          this.fullThreads.delete(root.id);
          expansion.set(root.id, matchedReplies ? batch : 0);
        } else {
          this.fullThreads.add(root.id);
          expansion.set(root.id, allReplies.length);
        }
        this.renderKeeping(root.id);
        if (openingFull) {
          const parentEl = this.nodes.get(root.id)?.element;
          const threadEl = parentEl?.closest?.('.thread') || parentEl;
          if (threadEl) this.revealElementInView(threadEl, { anchorTopEl: parentEl || threadEl, smooth: true });
        }
      });
      ctxBtn.title = fullOpen ? 'Show only matching comments in this thread' : 'View this comment in its full thread context';
      rootRow.actions.append(ctxBtn);
    }
    thread.append(rootRow.element);
    if (amount) {
      const list = document.createElement('div');
      list.className = 'reply-list';
      for (const reply of activeReplies.slice(0, amount)) {
        const replyRow = this.renderRecord(reply, { isReply: true });
        if (hasHiddenReplies && !fullOpen) {
          const replyCtx = button('Full thread', 'text-button thread-context-btn', () => {
            this.fullThreads.add(root.id);
            expansion.set(root.id, allReplies.length);
            this.jumpReply = reply.id;
            this.renderKeeping(reply.id);
          });
          replyCtx.title = 'View this reply with its parent comment and full reply chain';
          replyRow.actions.append(replyCtx);
        }
        list.append(replyRow.element);
      }
      if (amount < count) {
        const next = Math.min(batch, count - amount);
        const firstNewReplyId = activeReplies[amount]?.id || null;
        list.append(button('Show ' + next + ' more ' + (next === 1 ? 'reply' : 'replies'), 'text-button', () => {
          expansion.set(root.id, amount + batch);
          this.renderKeeping(root.id);
          const parentEl = this.nodes.get(root.id)?.element;
          const threadEl = parentEl?.closest?.('.thread') || parentEl;
          const firstNewEl = firstNewReplyId ? this.nodes.get(firstNewReplyId)?.element : null;
          if (threadEl) {
            this.revealElementInView(threadEl, {
              anchorTopEl: firstNewEl || parentEl || threadEl,
              smooth: true,
            });
          }
        }));
      } else if (!hasActive && this.isStreaming && !this.completedReplyParents.has(root.id) && count < expectedReplies) {
        const loadingMore = document.createElement('span');
        loadingMore.className = 'likes';
        loadingMore.textContent = 'Loading remaining replies…';
        list.append(loadingMore);
      }
      thread.append(list);
    }
    return thread;
  }

  renderRecord(record, { stackRole = null, stackKey = null, stackExpanded = false, stackCount = 0, isReply = false } = {}) {
    const element = document.createElement('article');
    element.className = 'entry';
    element.dataset.commentId = record.id;
    if (stackRole) element.classList.add('stacked', stackRole === 'top' ? 'stack-top' : 'stack-member');
    const match = this.query ? this.matchInfo?.get(record.id) : null;
    if (isReply && match) element.classList.add('search-reply-hit');
    const byCreator = isCreatorRecord(record, this.datasetStats?.metadata, this.datasetStats?.creatorHandle);
    const avatar = document.createElement('span');
    avatar.className = byCreator ? 'avatar creator-avatar' : 'avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = (record.author || '?').slice(0, 1).toUpperCase();
    const avatarUrl = YTCT.resolveCommentAvatar
      ? YTCT.resolveCommentAvatar(record, this.avatars)
      : safeAvatar(record.avatar);
    let avatarHydrated = false;
    if (avatarUrl) {
      this.attachAvatarImage(avatar, avatarUrl);
      avatarHydrated = true;
    } else if (record.authorChannelId && !this.avatars && this.avatarLoader) {
      this.requestLazyAvatars();
    }
    const body = document.createElement('div');
    body.className = 'entry-body';
    const byline = document.createElement('div');
    byline.className = 'byline';
    const author = document.createElement('span');
    author.className = byCreator ? 'author creator-author' : 'author';
    author.textContent = '@' + (record.author || 'unknown');
    const published = document.createElement('span');
    published.className = 'published';
    published.textContent = record.published || '';
    byline.append(author, published);
    let newBadge = null;
    if (!isReply && this.newCommentIds?.has(record.id)) {
      element.classList.add('is-new-comment');
      newBadge = document.createElement('span');
      newBadge.className = 'new-comment-badge';
      newBadge.textContent = 'New';
      newBadge.title = 'New comment added while reading';
      byline.append(newBadge);
    }
    if (match) {
      const badge = document.createElement('span');
      badge.className = 'match-badge' + (match.matchType === 'exact' || match.matchType === 'regex' ? ' exact' : match.semanticPct ? ' semantic' : '');
      if (match.matchType === 'regex') badge.textContent = 'Regex';
      else if (match.matchType === 'exact+semantic') badge.textContent = 'Exact · ' + match.semanticPct + '%';
      else if (match.matchType === 'exact') badge.textContent = 'Exact';
      else if (match.matchType === 'fuzzy+semantic') badge.textContent = 'Fuzzy · ' + match.semanticPct + '%';
      else if (match.matchType === 'semantic') badge.textContent = 'Semantic ' + match.semanticPct + '%';
      else badge.textContent = 'Fuzzy';
      byline.append(badge);
    }
    const text = document.createElement('div');
    text.className = 'comment-text';
    const actions = document.createElement('div');
    actions.className = 'comment-actions';
    if (parseLikes(record.likes) > 0) {
      const likes = document.createElement('span');
      likes.className = 'likes';
      likes.title = record.likes + ' likes';
      likes.append(svg('M7 10v10M7 10l5-7c2 0 2 2 2 3l-.5 4H19a2 2 0 0 1 2 2l-1.5 6a2 2 0 0 1-2 2H3v-9h4Z'), String(record.likes));
      actions.append(likes);
    }
    if (record.hearted === true) {
      const heart = document.createElement('span');
      heart.className = 'creator-heart';
      heart.title = 'Hearted by the channel creator';
      const icon = svg('M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z');
      icon.classList.add('heart-fill');
      heart.append(icon, 'Creator');
      actions.append(heart);
    }
    const more = button('Read more', 'text-button read-more-btn', () => {
      const rowRef = this.nodes.get(record.id);
      const prevVisibleWords = rowRef ? this.measureRowVisibleWords(rowRef, { viewportClip: false }) : 0;
      const expanded = !this.full.has(record.id);
      if (expanded) this.full.add(record.id);
      else this.full.delete(record.id);
      if (rowRef) {
        this.updateRowMark(rowRef);
        this.syncRowReadMore(rowRef);
        const totalWords = Math.max(1, countWords(rowRef.text?.textContent || record.text || ''));
        const listRect = this.list.getBoundingClientRect();
        const visibleBottom = this.getVisibleBottom(listRect);
        const visibleHeight = Math.max(48, visibleBottom - listRect.top);
        const elRect = rowRef.element.getBoundingClientRect();
        const willFitAfterReveal = expanded && (elRect.height <= visibleHeight - 16);
        const fullyVisibleInViewport = elRect.bottom <= visibleBottom + 4 || willFitAfterReveal;
        const visibleWordsNow = expanded
          ? (fullyVisibleInViewport ? totalWords : this.measureRowVisibleWords(rowRef, { viewportClip: true }))
          : this.measureRowVisibleWords(rowRef, { viewportClip: false });
        // Notify auto-scroll first because handleReadMoreAutoScroll cancels active animations before rescheduling.
        this.onReadMoreToggle?.({
          id: record.id,
          expanded,
          prevVisibleWords,
          visibleWordsNow,
          totalWords,
          fullyVisibleInViewport,
        });
        if (expanded) {
          this.revealElementInView(rowRef.element, { anchorTopEl: rowRef.element, smooth: true });
        }
        this.updateNewScrollbarMarkers();
      } else {
        this.updateMarks();
      }
    });
    actions.prepend(more);
    body.append(byline, text, actions);
    element.append(avatar, body);

    if (stackRole === 'top' && stackCount > 4 && !stackExpanded) {
      element.classList.add('has-stack-badge');
      const countBadge = document.createElement('span');
      countBadge.className = 'stack-count-badge';
      countBadge.textContent = String(stackCount);
      countBadge.title = stackCount + ' comments in this stack';
      countBadge.setAttribute('aria-label', stackCount + ' comments in this stack');
      element.append(countBadge);
    }

    if (stackRole === 'top' && stackKey) {
      const arrow = document.createElement('button');
      arrow.type = 'button';
      arrow.className = 'stack-arrow';
      arrow.setAttribute('aria-expanded', String(stackExpanded));
      arrow.title = stackExpanded
        ? 'Collapse the ' + stackCount + ' comments in this time range'
        : stackCount + ' comments are within the stack window — expand';
      arrow.setAttribute('aria-label', arrow.title);
      arrow.append(svg(stackExpanded ? 'm7 14 5-5 5 5' : 'm7 10 5 5 5-5'));
      arrow.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.expandedStacks.has(stackKey)) this.expandedStacks.delete(stackKey);
        else this.expandedStacks.add(stackKey);
        this.renderKeeping(record.id);
      });
      element.prepend(arrow);
    } else if (stackRole === 'member') {
      const spacer = document.createElement('span');
      spacer.className = 'stack-arrow-spacer';
      spacer.setAttribute('aria-hidden', 'true');
      element.prepend(spacer);
    }

    const row = { element, text, actions, more, record, avatarEl: avatar, avatarHydrated, newBadge, displayed: null, highlightKey: '', clamp: null };
    this.nodes.set(record.id, row);
    return row;
  }

  updateRowMark(row) {
    const { record, element, text } = row;
    const hit = this.active?.get(record.id);
    const full = this.full.has(record.id);
    // Timestamp-only mode always starts at the top of the comment and cuts it to four lines.
    const cut = this.timestampOnly.checked && !full;
    const preview = !!hit && !full && !cut;
    const value = preview ? sidebarPreview(record.text, hit) : record.text || '(No text)';
    const clamp = !full && !preview;
    let changed = false;
    element.classList.toggle('marked', !!hit || this.focused === record.id);
    if (row.clamp !== clamp) {
      row.clamp = clamp;
      changed = true;
    }
    text.classList.toggle('clamped', clamp);
    const nextHighlightKey = this.highlightKey || '';
    if (row.displayed !== value || row.highlightKey !== nextHighlightKey) {
      row.displayed = value;
      row.highlightKey = nextHighlightKey;
      text.replaceChildren();
      appendCommentText(text, value, this.key, this.duration, this.seek, this.highlightRegex, record.emotes);
      changed = true;
    }
    return changed;
  }

  updateMarks() {
    let changed = false;
    for (const row of this.nodes.values()) {
      if (this.updateRowMark(row)) changed = true;
    }
    if (changed) this.syncReadMore();
  }

  syncRowReadMore(row) {
    const full = this.full.has(row.record.id);
    const original = row.record.text || '(No text)';
    const isPreview = row.displayed !== original;
    if (full) {
      const needsToggle = exceedsClampLines(row.text);
      row.more.hidden = !needsToggle;
      row.more.textContent = 'Show less';
      row.more.setAttribute('aria-expanded', 'true');
    } else {
      const clipped = row.text.classList.contains('clamped')
        && row.text.scrollHeight > row.text.clientHeight + 1;
      row.more.hidden = !clipped && !isPreview;
      row.more.textContent = 'Read more';
      row.more.setAttribute('aria-expanded', 'false');
    }
  }

  // Show "Read more" only when clamping actually hides text at the current panel width.
  syncReadMore() {
    for (const row of this.nodes.values()) this.syncRowReadMore(row);
  }
}
