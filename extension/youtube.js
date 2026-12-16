// YouTube's main world. This code uses YouTube's own data and has no extension API access.
(() => {
  'use strict';
  if (window.__ytctCollector) return;
  window.__ytctCollector = true;
  const pageWin = window;
  const pageDoc = document;

  function sourceKey() {
    const video = location.pathname === '/watch' && new URLSearchParams(location.search).get('v');
    const post = /\/post\/([^/]+)/.exec(location.pathname);
    if (video) return 'video:' + video;
    if (post) return 'post:' + post[1];
    return location.pathname;
  }

  function formatDuration(total) {
    const s = Math.max(0, Math.floor(total));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const two = (n) => String(n).padStart(2, '0');
    return (h ? h + ':' + two(m) : String(m)) + ':' + two(sec);
  }

  function parseTimestampToSeconds(ts) {
    const value = String(ts || '').trim();
    if (!/^\d+:(?:[0-5]\d:)?[0-5]\d$/.test(value)) return null;
    return value.split(':').reduce((sec, part) => sec * 60 + Number(part), 0);
  }

  function cleanLabel(text, limit) {
    return String(text || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit).trim();
  }

  const DELAY_MS = 80;
  const REPLY_CONCURRENCY = 4;
  const MAX_PAGE_ATTEMPTS = 5;
  const PAGE_TIMEOUT_MS = 30000;
  const DEADLINE_MINUTES = 90; // hard wall-clock guard for very large sections
  const MAX_CEILING = 35000; // absolute request ceiling, even if YouTube keeps yielding
  const DEFAULT_LIMIT_MB = 15;
  const FINALIZE_CHUNK_SIZE = 5000;
  const AVATAR_SUFFIX_88 = '=s88-c-k-c0x00ffffff-no-rj';
  const encoder = new TextEncoder();

  function normalizeLimitMB(raw) {
    const n = Math.floor(Number(raw));
    if (n === 48) return 48;
    if (n === 32) return 32;
    return DEFAULT_LIMIT_MB;
  }

  function compactAvatarUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim().slice(0, 2048);
    if (!trimmed) return '';
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
      const h = url.hostname;
      const allowed = h === 'yt3.ggpht.com' || h === 'yt3.googleusercontent.com' || h === 'i.ytimg.com'
        || /^yt\d+\.ggpht\.com$/.test(h) || /^lh\d+\.googleusercontent\.com$/.test(h);
      if (!allowed) return '';
      if (h === 'yt3.ggpht.com') {
        const path = url.pathname.replace(/^\/+/, '');
        if (!path) return '';
        if (path.endsWith(AVATAR_SUFFIX_88)) return 'g:' + path.slice(0, -AVATAR_SUFFIX_88.length);
        return 'p:' + path;
      }
      return url.origin + url.pathname;
    } catch {
      return '';
    }
  }

  function createCollectionState(options = {}) {
    const limitMB = normalizeLimitMB(options.limitMB);
    const limitBytes = limitMB * 1024 * 1024;
    const maxComments = limitMB * 5000;
    const oversizedThreshold = Math.min(maxComments, Math.floor(limitBytes / 320));
    return {
      running: false,
      aborted: false,
      phase: 'idle',
      limitMB,
      limitBytes,
      maxComments,
      oversizedThreshold,
      oversizedCollectSort: options.oversizedCollectSort === 'newest' ? 'newest' : 'top',
      preferredSort: options.preferredSort === 'newest' ? 'newest' : 'top',
      directExport: options.directExport === true,
      comments: new Map(),
      avatars: Object.create(null),
      pendingAvatars: Object.create(null),
      collectedTotal: 0,
      collectedTops: 0,
      collectedReplies: 0,
      baseCommentCount: 0,
      commentBytes: 0,
      limitReached: false,
      queue: [],
      priorityQueue: [],
      prioritizedParents: new Set(),
      replyTokensByParent: new Map(),
      activeReplyFetches: new Map(),
      completedReplyParents: new Set(),
      queuedKeys: new Set(),
      seenTokens: new Set(),
      pendingStreamBatch: [],
      streamedCount: 0,
      streamedMetaSent: false,
      lastStreamFlush: 0,
      rateLimitedUntil: 0,
      seq: 0,
      requests: 0,
      attempts: 0,
      maxRequests: 2000,
      stats: { topPages: 0, replyPages: 0 },
      topStreak: 0,
      sortRequested: false,
      sortApplied: '',
      sortConfirmed: false,
      switchedFromTop: false,
      skipInitialTopPage: false,
      deferredNewestOpt: null,
      detectedSortOpts: null,
      fallbackNewestToken: null,
      fallbackNewestUsed: false,
      reported: 0,
      startedAt: null,
      lastGainAt: 0,
      statusText: 'idle',
      errors: [],
      failedReplyParents: new Set(),
      incremental: false,
      knownTopIds: null,
      knownAllIds: null,
      knownReplyCounts: null,
      baselineCount: 0,
      overlapStreak: 0,
      overlapReached: false,
      replyScanPages: 0,
      updatedReplyCounts: null,
      result: { status: 'idle', reason: 'collection has not run' },
    };
  }

  function clearRetainedComments() {
    state.comments.clear();
    state.avatars = Object.create(null);
    state.pendingAvatars = Object.create(null);
    state.pendingStreamBatch.length = 0;
    state.commentBytes = 0;
    state.updatedReplyCounts = null;
  }

  const state = createCollectionState();
  let collectionSource = sourceKey();
  let sourceGeneration = 0;
  let activeCollection = null;
  let savedSeedToken = null;

  function sleep(ms, signal) {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      function cancel() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  function paceDelay(ms, signal) {
    signal?.throwIfAborted();
    // Chromium clamps background-tab setTimeout to >=1000ms; when hidden and not rate-limited,
    // network RTT already paces requests naturally, so yield immediately instead of stalling.
    if (pageDoc.visibilityState === 'hidden' && ms <= 200 && Date.now() >= state.rateLimitedUntil) {
      return Promise.resolve();
    }
    return sleep(ms, signal);
  }

  const waitFor = async (fn, timeoutMs, intervalMs, signal) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (signal) signal.throwIfAborted();
      const v = fn();
      if (v) return v;
      await sleep(intervalMs || 250, signal);
    }
    return null;
  };

  const tokenKey = (endpoint, token) => endpoint + '|' + token;

  function endpointFromUrl(url) {
    if (!url) return defaultEndpoint();
    if (url.indexOf('/youtubei/v1/browse') !== -1) return 'browse';
    if (url.indexOf('/youtubei/v1/next') !== -1) return 'next';
    return defaultEndpoint();
  }

  function defaultEndpoint() {
    return /^\/watch/.test(location.pathname) ? 'next' : 'browse';
  }

  function endpointOf(contEndpoint, fallback) {
    const u =
      contEndpoint &&
      contEndpoint.commandMetadata &&
      contEndpoint.commandMetadata.webCommandMetadata &&
      contEndpoint.commandMetadata.webCommandMetadata.apiUrl;
    if (typeof u === 'string') {
      if (u.indexOf('/next') !== -1) return 'next';
      if (u.indexOf('/browse') !== -1) return 'browse';
    }
    return fallback || defaultEndpoint();
  }

  let transcriptController = null;
  let activeDirectExport = null;
  let lastProgress = 0;
  const pageFetch = window.fetch.bind(window);
  function syncCollectionSource() {
    const key = sourceKey();
    if (key === collectionSource) return;
    activeCollection?.controller.abort(new Error('Source changed.'));
    activeDirectExport?.controller.abort(new Error('Source changed.'));
    transcriptController?.abort(new Error('Source changed.'));
    activeCollection = null;
    activeDirectExport = null;
    collectionSource = key;
    sourceGeneration++;
    savedSeedToken = null;
    Object.assign(state, createCollectionState());
    resetMetadata();
    updateProgressUI(true);
    publishVideoType(0);
  }

  // ------------------------------------------------------------------ capture
  const nativeFetch = pageFetch;

  pageWin.fetch = function () {
    const promise = nativeFetch.apply(pageWin, arguments);
    try {
      const input = arguments[0];
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const endpoint = url && new URL(url, location.href);
      if (endpoint?.origin === location.origin && /^\/youtubei\/v1\/(browse|next)$/.test(endpoint.pathname)) {
        syncCollectionSource();
        const generation = sourceGeneration;
        promise.then(async (res) => {
          const json = await res.clone().json();
          if (generation !== sourceGeneration || collectionSource !== sourceKey()) return;
          const items = continuationItems(json);
          const isTopPage = items.some((item) => item.commentThreadRenderer || item.commentsHeaderRenderer)
            || commentMutations(json).some((m) => {
              const properties = m?.payload?.commentEntityPayload?.properties;
              return properties?.commentId && !properties.replyLevel;
            });
          // Replies opened by the page lack a trusted parent. The crawler follows the thread's token.
          if (!isTopPage) return;
          // Avoid injecting stale page-load tokens once a full collection has finished, switched to reply phase, or is running an incremental refresh.
          if (state.result.status === 'complete' || state.phase === 'replies' || state.incremental) return;
          ingest(json, null, endpointFromUrl(url), true, items);
          updateProgressUI();
        }).catch(() => {});
      }
    } catch (e) {}
    return promise;
  };

  // ------------------------------------------------------------------ parsing
  function continuationItems(data) {
    const items = [];
    for (const ep of data.onResponseReceivedEndpoints || []) {
      for (const k of Object.keys(ep)) {
        const ci = ep[k] && ep[k].continuationItems;
        if (Array.isArray(ci)) items.push.apply(items, ci);
      }
    }
    return items;
  }

  function isEmptyReplyPage(data, parent) {
    if (!parent) return false;
    const endpoints = data.onResponseReceivedEndpoints || [];
    if (!endpoints.length) return true;
    // YouTube sometimes omits or returns empty continuationItems for a thread with deleted/hidden replies.
    return endpoints.some((endpoint) => {
      const action = endpoint?.appendContinuationItemsAction || endpoint?.reloadContinuationItemsCommand;
      if (!action) return false;
      const items = action.continuationItems;
      return items === undefined || (Array.isArray(items) && items.length === 0);
    });
  }

  function extractEmotes(contentObj, rawText) {
    const runs = contentObj?.attachmentRuns;
    if (!Array.isArray(runs) || !runs.length || !rawText) return null;
    const emotes = Object.create(null);
    let count = 0;
    for (const run of runs) {
      if (count >= 40) break;
      const start = Number(run?.startIndex);
      const len = Number(run?.length);
      if (!Number.isInteger(start) || !Number.isInteger(len) || start < 0 || len <= 0 || start + len > rawText.length) continue;
      const sources = run?.element?.type?.imageType?.image?.sources;
      const rawUrl = Array.isArray(sources) && sources.length
        ? (sources[sources.length - 1]?.url || sources[0]?.url || '')
        : '';
      if (typeof rawUrl !== 'string' || !/^https:\/\//i.test(rawUrl)) continue;
      const token = rawText.slice(start, start + len).trim();
      if (!token || token.length > 80) continue;
      if (!Object.hasOwn(emotes, token)) {
        emotes[token] = rawUrl;
        count++;
      }
    }
    return count > 0 ? emotes : null;
  }

  function detectCommentsDisabled(data) {
    let disabled = false;
    (function walk(node, depth) {
      if (disabled || !node || typeof node !== 'object' || depth > 50) return;
      if (node.messageRenderer) {
        const msg = runsToText(node.messageRenderer.text) || runsToText(node.messageRenderer.subtext);
        if (/comments are turned off/i.test(msg)) {
          disabled = true;
          return;
        }
      }
      if (node.commentsEntryPointHeaderRenderer) {
        const msg = runsToText(node.commentsEntryPointHeaderRenderer.headerText)
          + ' ' + runsToText(node.commentsEntryPointHeaderRenderer.contentRenderer?.commentsEntryPointTeaserRenderer?.teaserContent);
        if (/comments are turned off/i.test(msg)) {
          disabled = true;
          return;
        }
      }
      for (const k in node) walk(node[k], depth + 1);
    })(data, 0);
    return disabled;
  }

  function commentMutations(data) {
    return data.frameworkUpdates?.entityBatchUpdate?.mutations || [];
  }

  function parseMutations(data, parentId, fromCapture) {
    const out = [];
    const mutations = commentMutations(data);
    const heartByKey = new Map();
    for (const m of mutations) {
      const ts = m?.payload?.engagementToolbarStateEntityPayload;
      if (ts) {
        const key = ts.key || m.entityKey;
        if (key) heartByKey.set(key, ts.heartState === 'TOOLBAR_HEART_STATE_HEARTED');
      }
    }
    const toolbarKeyByCommentId = new Map();
    if (heartByKey.size) {
      (function collectToolbarKeys(node, depth) {
        if (!node || typeof node !== 'object' || depth > 35) return;
        if (Array.isArray(node)) {
          for (const item of node) collectToolbarKeys(item, depth + 1);
          return;
        }
        const vm = node.commentViewModel;
        if (vm && typeof vm === 'object' && vm.commentId && vm.toolbarStateKey) {
          toolbarKeyByCommentId.set(vm.commentId, vm.toolbarStateKey);
        }
        for (const k in node) {
          if (k !== 'frameworkUpdates') collectToolbarKeys(node[k], depth + 1);
        }
      })(data, 0);
    }
    for (const m of mutations) {
      const p = m?.payload?.commentEntityPayload;
      if (!p?.properties || (fromCapture && p.properties.replyLevel > 0)) continue;
      const cid = p.properties.commentId;
      if (!cid) continue;
      const published = p.properties.publishedTime || '';
      const toolbarKey = p.properties.toolbarStateKey || toolbarKeyByCommentId.get(cid) || '';
      const hearted = toolbarKey ? heartByKey.get(toolbarKey) === true : false;
      const isCreator = p.author?.isCreator === true;
      const edited = /\(edited\)/i.test(published);
      const rawText = String(p.properties.content?.content || '').slice(0, 32768);
      const emotes = extractEmotes(p.properties.content, rawText);
      const rawLikes = String(p.toolbar?.likeCountNotliked || '').trim()
        || String(p.toolbar?.likeCountLiked || '').trim()
        || '0';
      const replyCount = String(p.toolbar?.replyCount || '').trim();
      const author = String(p.author?.displayName || '').replace(/^@+/, '').trim();
      const authorChannelId = p.author?.channelId || '';
      const rawAvatar = p.author?.avatarThumbnailUrl || '';
      out.push({
        id: cid,
        parent: parentId || null,
        author,
        authorChannelId,
        avatar: rawAvatar,
        text: rawText,
        published,
        likes: rawLikes,
        replyCount,
        hearted,
        isCreator,
        edited,
        emotes,
      });
    }
    return out;
  }

  function harvestEntities(data, parentId, fromCapture) {
    let added = 0;
    const parsed = parseMutations(data, parentId, fromCapture);
    for (const row of parsed) {
      const cid = row.id;
      if (state.comments.has(cid)) continue;
      if (state.incremental) {
        if (!parentId && state.knownTopIds?.has(cid)) continue;
        if (parentId && state.knownAllIds?.has(cid)) continue;
      }
      const compact = { i: cid };
      if (row.parent) compact.p = row.parent;
      if (row.author) compact.a = row.author;
      if (row.authorChannelId) compact.c = row.authorChannelId;
      if (row.text) compact.t = row.text;
      if (row.published) compact.d = row.published;
      if (row.likes && row.likes !== '0') compact.l = row.likes;
      if (row.replyCount && row.replyCount !== '0') compact.r = row.replyCount;
      compact.s = state.seq++;
      if (row.hearted) compact.h = 1;
      if (row.isCreator) compact.k = 1;
      if (row.edited) compact.e = 1;
      if (row.emotes) compact.m = row.emotes;

      let avatarBytes = 0;
      const compAvatar = compactAvatarUrl(row.avatar);
      if (compAvatar) {
        if (row.authorChannelId) {
          if (!Object.hasOwn(state.avatars, row.authorChannelId)) {
            state.avatars[row.authorChannelId] = compAvatar;
            state.pendingAvatars[row.authorChannelId] = compAvatar;
            avatarBytes = row.authorChannelId.length + compAvatar.length + 6;
          }
        } else {
          compact.v = compAvatar;
        }
      }

      const bytes = encoder.encode(JSON.stringify(compact)).byteLength + 1 + avatarBytes;
      if (state.baseCommentCount + state.comments.size >= state.maxComments || state.commentBytes + bytes > state.limitBytes) {
        state.limitReached = true;
        break;
      }
      state.commentBytes += bytes;
      state.comments.set(cid, compact);
      state.collectedTotal++;
      if (row.parent) state.collectedReplies++;
      else state.collectedTops++;
      if (state.running && !state.incremental) state.pendingStreamBatch.push(compact);
      added++;
    }
    return added;
  }

  function threadIdOf(thread) {
    if (!thread) return null;
    const cv = thread.commentViewModel;
    if (cv && cv.commentViewModel && cv.commentViewModel.commentId) return cv.commentViewModel.commentId;
    if (cv && cv.commentId) return cv.commentId;
    if (thread.comment && thread.comment.commentRenderer && thread.comment.commentRenderer.commentId) return thread.comment.commentRenderer.commentId;
    return null;
  }

  function collectTokens(items, inheritedParent, endpoint) {
    const found = [];
    for (const it of items) {
      if (it.commentThreadRenderer) {
        const tid = threadIdOf(it.commentThreadRenderer);
        const subs = it.commentThreadRenderer.replies;
        if (subs) {
          (function walk(node, parent) {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
              for (const x of node) walk(x, parent);
              return;
            }
            const cc = (node.continuationEndpoint && node.continuationEndpoint.continuationCommand) || node.continuationCommand;
            if (cc && typeof cc.token === 'string') {
              found.push({ token: cc.token, parent: parent || null, endpoint: endpointOf(node.continuationEndpoint || node, endpoint) });
            }
            for (const k in node) if (k !== 'continuationEndpoint' && k !== 'continuationCommand') walk(node[k], parent);
          })(subs, tid);
        }
      } else if (it.continuationItemRenderer) {
        const ce = it.continuationItemRenderer.continuationEndpoint;
        const cc = ce && ce.continuationCommand;
        if (cc && typeof cc.token === 'string') {
          found.push({ token: cc.token, parent: inheritedParent || null, endpoint: endpointOf(ce, endpoint) });
        }
      }
    }
    return found;
  }

  function pushToken(token, parent, endpoint) {
    if (!token) return;
    const ep = endpoint || defaultEndpoint();
    const key = tokenKey(ep, token);
    if (state.seenTokens.has(key)) return;
    if (state.queuedKeys.has(key)) return;
    state.queuedKeys.add(key);
    const entry = { key, token, parent: parent || null, endpoint: ep };
    if (entry.parent && state.prioritizedParents.has(entry.parent)) {
      state.priorityQueue.push(entry);
    } else {
      state.queue.push(entry);
    }
    if (entry.parent) {
      let bucket = state.replyTokensByParent.get(entry.parent);
      if (!bucket) {
        bucket = new Set();
        state.replyTokensByParent.set(entry.parent, bucket);
      }
      bucket.add(entry);
    }
  }

  function prioritizeReplies(parentId) {
    if (typeof parentId !== 'string' || !parentId) return { queued: false };
    state.prioritizedParents.add(parentId);
    let moved = 0;
    for (let i = state.queue.length - 1; i >= 0; i--) {
      if (state.queue[i].parent === parentId) {
        const [item] = state.queue.splice(i, 1);
        state.priorityQueue.unshift(item);
        moved++;
      }
    }
    const inFlight = (state.activeReplyFetches.get(parentId) || 0) > 0;
    const pendingInPriority = state.priorityQueue.some((e) => e.parent === parentId);
    const alreadyDone = state.completedReplyParents.has(parentId) || (!moved && !inFlight && !pendingInPriority);
    return { queued: moved > 0 || inFlight || pendingInPriority, moved, alreadyDone };
  }

  function finishReplyTokenForParent(parentId, entry) {
    if (!parentId) return;
    const bucket = state.replyTokensByParent.get(parentId);
    if (bucket) {
      bucket.delete(entry);
      if (bucket.size === 0) state.replyTokensByParent.delete(parentId);
    }
    const remainingQueued = (state.replyTokensByParent.get(parentId)?.size || 0) > 0;
    const remainingActive = (state.activeReplyFetches.get(parentId) || 0) > 0;
    if (!remainingQueued && !remainingActive) {
      state.completedReplyParents.add(parentId);
    }
  }

  function flushStreamBatch(force = false, completedParents = null) {
    if (state.incremental) return;
    const now = Date.now();
    const hasComments = state.pendingStreamBatch.length > 0;
    const hasCompleted = Array.isArray(completedParents) && completedParents.length > 0;
    if (!hasComments && !hasCompleted) return;
    const firstBatch = state.streamedCount === 0 && hasComments;
    const flushIntervalMs = state.comments.size >= 20000 ? 3000
      : state.comments.size >= 5000 ? 1500
      : state.comments.size >= 1000 ? 750
      : 300;
    if (!force && !firstBatch && now - state.lastStreamFlush < flushIntervalMs) return;
    state.lastStreamFlush = now;
    const comments = state.pendingStreamBatch.splice(0);
    const avatarsDelta = Object.keys(state.pendingAvatars).length ? { ...state.pendingAvatars } : null;
    state.pendingAvatars = Object.create(null);
    state.streamedCount += comments.length;
    const meta = !state.streamedMetaSent ? metadataForExport() : null;
    if (meta) state.streamedMetaSent = true;
    send({
      event: 'stream-batch',
      key: collectionSource,
      batch: {
        source: canonicalSource(),
        metadata: meta,
        reportedCount: state.reported,
        phase: state.phase,
        totalCount: state.collectedTotal,
        pendingReplyParents: state.replyTokensByParent.size,
        completedReplyParents: hasCompleted ? completedParents : [],
        ...(avatarsDelta ? { avatars: avatarsDelta } : {}),
        comments,
      },
    });
  }

  // ---- reported count ----
  function parseCountText(text) {
    const m = /([\d.,]+)\s*([KMB])?/i.exec(String(text || '').replace(/\s+/g, ' '));
    if (!m) return 0;
    let n = parseFloat(m[1].replace(/,/g, ''));
    const u = (m[2] || '').toUpperCase();
    if (u === 'K') n *= 1e3;
    else if (u === 'M') n *= 1e6;
    else if (u === 'B') n *= 1e9;
    return Math.round(n);
  }

  function readReportedCount() {
    const nodes = Array.from(document.querySelectorAll('ytd-comments-header-renderer #count'));
    const visible = nodes.filter(isVisible)[0] || nodes[0];
    if (!visible) return 0;
    return parseCountText(visible.textContent);
  }

  // Request budget scales with the section size YouTube advertises: ~20 comments per page,
  // plus reply pages. 4x the page count covers reply-heavy sections; hard-capped.
  function computeBudget(reported) {
    if (!reported || reported < 20) return 2000;
    const est = Math.ceil(reported / 20) * 4;
    return Math.min(Math.max(est, 400), MAX_CEILING);
  }

  // ---- sort switching ----
  function detectSort(data, endpoint) {
    let header = null;
    (function find(node, depth) {
      if (header || !node || typeof node !== 'object' || depth > 60) return;
      const candidate = node.commentsHeaderRenderer;
      if (candidate?.sortMenu?.sortFilterSubMenuRenderer?.subMenuItems?.length) {
        header = candidate;
        return;
      }
      for (const k in node) find(node[k], depth + 1);
    })(data, 0);

    const sm = header && header.sortMenu && header.sortMenu.sortFilterSubMenuRenderer;
    if (!sm || !Array.isArray(sm.subMenuItems)) return null;

    const opts = [];
    for (const it of sm.subMenuItems) {
      const se = it.serviceEndpoint;
      const tok = se && se.continuationCommand && se.continuationCommand.token;
      if (!tok) continue;
      opts.push({ title: String(it.title || ''), selected: !!it.selected, token: tok, endpoint: endpointOf(se, endpoint || defaultEndpoint()) });
    }
    return opts.length ? opts : null;
  }

  function applySortSwitch(opts, { fromPageResponse = false } = {}) {
    if (!opts || state.sortRequested) return;
    // When a section clearly exceeds the configured in-panel cap, default to Top comments
    // so the cap captures highest-value comments unless the user explicitly prefers Newest.
    const exceedsCap = !state.incremental && !state.directExport
      && state.reported > 0 && state.oversizedThreshold > 0
      && state.reported > state.oversizedThreshold;
    const wantTop = exceedsCap && state.oversizedCollectSort !== 'newest';
    const topOpt = opts.find((o) => /top/i.test(o.title)) || opts[0];
    const newestOpt = opts.find((o) => /new/i.test(o.title)) || null;
    const wantFirstPageTop = !state.incremental && !state.directExport && state.preferredSort !== 'newest';
    const wantFirstPageNewest = !state.incremental && !state.directExport && state.preferredSort === 'newest';

    // When the side panel is viewing Top or Timestamps on a normal (or oversized-newest) video,
    // harvest YouTube's default Top page 1 first, then switch to Newest for subsequent pages so
    // top-of-feed comments appear immediately with minimal injection above the scroll position.
    if (!wantTop && wantFirstPageTop && newestOpt) {
      if (!fromPageResponse) {
        state.deferredNewestOpt = newestOpt;
        return;
      }
      state.sortRequested = true;
      state.deferredNewestOpt = null;
      if (newestOpt.selected) {
        state.sortApplied = newestOpt.title;
        state.sortConfirmed = true;
        return;
      }
      for (const q of state.queue) {
        if (q.parent) continue;
        state.seenTokens.add(q.key);
        state.queuedKeys.delete(q.key);
      }
      state.queue = state.queue.filter((q) => q.parent);
      const key = tokenKey(newestOpt.endpoint, newestOpt.token);
      state.seenTokens.delete(key);
      state.queuedKeys.add(key);
      state.switchedFromTop = true;
      state.skipInitialTopPage = false;
      state.queue.unshift({ key, token: newestOpt.token, parent: null, endpoint: newestOpt.endpoint, isSort: true });
      state.sortApplied = newestOpt.title;
      return;
    }

    // Oversized video configured for Top while the side panel is in Newest:
    // grab page 1 in Newest order first, then continue pass 1 with Top comments.
    if (wantTop && wantFirstPageNewest && newestOpt && topOpt && newestOpt.token !== topOpt.token) {
      state.sortRequested = true;
      for (const q of state.queue) {
        if (q.parent) continue;
        state.seenTokens.add(q.key);
        state.queuedKeys.delete(q.key);
      }
      state.queue = state.queue.filter((q) => q.parent);
      const key = tokenKey(newestOpt.endpoint, newestOpt.token);
      state.seenTokens.delete(key);
      state.queuedKeys.add(key);
      state.switchedFromTop = true;
      state.skipInitialTopPage = true;
      state.queue.unshift({
        key,
        token: newestOpt.token,
        parent: null,
        endpoint: newestOpt.endpoint,
        isSort: true,
        thenSwitchTo: topOpt,
      });
      state.sortApplied = topOpt.title;
      return;
    }

    const chosen = wantTop ? topOpt : newestOpt;
    if (!chosen) return;
    if (wantTop && newestOpt && newestOpt.token !== chosen.token) {
      state.fallbackNewestToken = { token: newestOpt.token, endpoint: newestOpt.endpoint, title: newestOpt.title };
    }
    state.sortRequested = true;
    if (chosen.selected) {
      state.sortApplied = chosen.title;
      state.sortConfirmed = true;
      return;
    }
    for (const q of state.queue) {
      if (q.parent) continue;
      state.seenTokens.add(q.key);
      state.queuedKeys.delete(q.key);
    }
    state.queue = state.queue.filter((q) => q.parent);
    const key = tokenKey(chosen.endpoint, chosen.token);
    state.seenTokens.delete(key);
    state.queuedKeys.add(key);
    state.switchedFromTop = !wantTop;
    state.skipInitialTopPage = state.incremental || (!state.directExport && !wantTop && wantFirstPageNewest);
    state.queue.unshift({ key: key, token: chosen.token, parent: null, endpoint: chosen.endpoint, isSort: true });
    state.sortApplied = chosen.title;
  }

  function extractHeaderCount(data) {
    let count = 0;
    (function find(node, depth) {
      if (count > 0 || !node || typeof node !== 'object' || depth > 50) return;
      const header = node.commentsHeaderRenderer;
      if (header) {
        const text = runsToText(header.countText) || runsToText(header.commentsCount);
        const parsed = parseCountText(text);
        if (parsed > 0) { count = parsed; return; }
      }
      const entryPoint = node.commentsEntryPointHeaderRenderer;
      if (entryPoint) {
        const parsed = parseCountText(runsToText(entryPoint.commentCount));
        if (parsed > 0) { count = parsed; return; }
      }
      for (const k in node) find(node[k], depth + 1);
    })(data, 0);
    return count;
  }

  function extractCommentTokensFromData(data, endpoint) {
    const tokens = [];
    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 80) return;
      const section = node.itemSectionRenderer;
      if (Array.isArray(section?.contents) && (
        /comments?/.test(section.targetId || section.sectionIdentifier || '')
        || section.contents.some((item) => item?.commentThreadRenderer)
      )) {
        for (const token of collectTokens(section.contents, null, endpoint)) {
          tokens.push(token);
        }
      }
      for (const value of Object.values(node)) walk(value, depth + 1);
    })(data, 0);
    return tokens;
  }

  function findInitialSeedTokens() {
    const key = collectionSource;
    const id = key.startsWith('video:') ? key.slice(6) : '';
    const data = !id || pageWin.ytInitialPlayerResponse?.videoDetails?.videoId === id
      ? watchResponseFor(id) || pageWin.ytInitialData : watchResponseFor(id);
    const endpoint = defaultEndpoint();
    const tokens = extractCommentTokensFromData(data, endpoint);
    if (tokens.length && !savedSeedToken) savedSeedToken = { ...tokens[0], fromLive: false, fetchedAt: 0 };
    return { tokens, data, endpoint };
  }

  function purgeTopQueue() {
    for (const queued of state.queue) {
      if (!queued.parent) state.queuedKeys.delete(queued.key);
    }
    state.queue = state.queue.filter((queued) => queued.parent);
  }

  function expectedNewComments() {
    return state.baselineCount > 0 && state.reported > state.baselineCount
      ? state.reported - state.baselineCount : 0;
  }

  function ingest(data, parentId, endpoint, fromCapture, items = continuationItems(data)) {
    const ep = endpoint || defaultEndpoint();
    if (!parentId) {
      const headerCount = extractHeaderCount(data);
      if (headerCount > 0) state.reported = headerCount;
      const detected = detectSort(data, ep);
      if (detected) state.detectedSortOpts = detected;
      if (!state.sortRequested) {
        if (detected) applySortSwitch(detected, { fromPageResponse: true });
        else if (state.deferredNewestOpt) applySortSwitch([state.deferredNewestOpt], { fromPageResponse: true });
      }
      if ((state.incremental || state.skipInitialTopPage) && state.switchedFromTop && !state.sortConfirmed) return 0;
    }
    const updatedReplyIds = new Set();
    if (state.incremental && !parentId && state.knownTopIds) {
      const liveReplyCounts = new Map();
      for (const m of commentMutations(data)) {
        const p = m?.payload?.commentEntityPayload;
        const cid = p?.properties?.commentId;
        if (cid && !p.properties.replyLevel) {
          const raw = String(p.toolbar?.replyCount || '').trim();
          liveReplyCounts.set(cid, { count: parseCountText(raw), raw });
        }
      }
      for (const item of items) {
        const thread = item.commentThreadRenderer;
        if (!thread) continue;
        const tid = threadIdOf(thread);
        if (!tid || !state.knownTopIds.has(tid)) continue;
        let info = liveReplyCounts.get(tid);
        if (!info || !info.count) {
          const rep = thread.replies?.commentRepliesRenderer;
          const label = runsToText(rep?.viewReplies?.buttonRenderer?.text) || runsToText(rep?.moreText) || '';
          const parsed = parseCountText(label);
          if (parsed > 0) info = { count: parsed, raw: String(parsed) };
        }
        const knownCount = state.knownReplyCounts?.get(tid) || 0;
        if (info && info.count > knownCount) {
          updatedReplyIds.add(tid);
          if (state.updatedReplyCounts && info.raw) state.updatedReplyCounts[tid] = info.raw;
        }
      }
    }
    const added = harvestEntities(data, parentId, fromCapture);
    if (items.length) {
      if (parentId) state.stats.replyPages++;
      else state.stats.topPages++;
      let stopTop = false;
      if (state.incremental && !parentId && state.knownTopIds) {
        if (!state.overlapReached) {
          for (const item of items) {
            if (!item.commentThreadRenderer) continue;
            const tid = threadIdOf(item.commentThreadRenderer);
            if (!tid) continue;
            if (state.knownTopIds.has(tid)) {
              state.overlapStreak++;
              if (state.overlapStreak >= 5) {
                state.overlapReached = true;
                break;
              }
            } else {
              state.overlapStreak = 0;
            }
          }
        }
        const expected = expectedNewComments();
        const satisfied = expected === 0 || state.comments.size >= expected;
        if (state.overlapReached && !satisfied) state.replyScanPages++;
        stopTop = state.overlapReached && (satisfied || state.replyScanPages > 25);
        if (stopTop) purgeTopQueue();
      }
      for (const t of collectTokens(items, parentId, ep)) {
        if (!parentId && !t.parent && state.switchedFromTop && (fromCapture || !state.sortConfirmed)) continue;
        if (state.incremental && !parentId) {
          if (!t.parent && stopTop) continue;
          if (t.parent && state.knownTopIds?.has(t.parent) && !updatedReplyIds.has(t.parent)) continue;
        }
        pushToken(t.token, parentId || t.parent, t.endpoint);
      }
    }
    return added;
  }

  function seedFromInitialData() {
    const { tokens, data, endpoint } = findInitialSeedTokens();
    let count = 0;
    for (const token of tokens) {
      pushToken(token.token, token.parent, token.endpoint);
      count++;
    }
    if (data) {
      const headerCount = extractHeaderCount(data);
      if (headerCount > 0) state.reported = headerCount;
      const detected = detectSort(data, endpoint);
      if (detected) state.detectedSortOpts = detected;
      if (!state.sortRequested && detected) applySortSwitch(detected);
    }
    return count;
  }

  function findPostBrowseEndpoint() {
    const appData = pageDoc.querySelector('ytd-app')?.data;
    const ep = appData?.endpoint?.browseEndpoint || pageWin.ytInitialData?.metadata?.channelMetadataRenderer?.browseEndpoint;
    if (ep?.browseId) return { browseId: ep.browseId, ...(ep.params ? { params: ep.params } : {}) };
    return null;
  }

  async function checkReportedCount() {
    const key = collectionSource;
    const cfg = getConfig();
    if (!cfg) return { count: readReportedCount() };
    const signal = AbortSignal.timeout(12000);
    // Always fetch a fresh continuation token first so YouTube returns the live comment count
    // instead of the stale count embedded in the page-load token.
    if (key.startsWith('video:')) {
      try {
        const data = await youtubePost(cfg, 'next', { videoId: key.slice(6) }, signal);
        if (sourceKey() !== key) return { count: 0 };
        const freshTokens = extractCommentTokensFromData(data, 'next');
        if (freshTokens.length) {
          savedSeedToken = { ...freshTokens[0], fromLive: true, fetchedAt: Date.now() };
          try {
            const headerData = await fetchPage(cfg, freshTokens[0].token, freshTokens[0].endpoint, signal);
            if (sourceKey() !== key) return { count: 0 };
            const exact = extractHeaderCount(headerData);
            if (exact > 0) return { count: exact };
          } catch {}
        }
        const count = extractHeaderCount(data);
        if (count > 0) return { count };
      } catch {}
    } else if (key.startsWith('post:')) {
      const browseEp = findPostBrowseEndpoint();
      if (browseEp) {
        try {
          const data = await youtubePost(cfg, 'browse', browseEp, signal);
          if (sourceKey() !== key) return { count: 0 };
          const freshTokens = extractCommentTokensFromData(data, 'browse');
          if (freshTokens.length) {
            savedSeedToken = { ...freshTokens[0], fromLive: true, fetchedAt: Date.now() };
            try {
              const headerData = await fetchPage(cfg, freshTokens[0].token, freshTokens[0].endpoint, signal);
              if (sourceKey() !== key) return { count: 0 };
              const exact = extractHeaderCount(headerData);
              if (exact > 0) return { count: exact };
            } catch {}
          }
          const count = extractHeaderCount(data);
          if (count > 0) return { count };
        } catch {}
      }
    }
    const seed = savedSeedToken || findInitialSeedTokens().tokens[0];
    if (seed) {
      try {
        const data = await fetchPage(cfg, seed.token, seed.endpoint, signal);
        if (sourceKey() !== key) return { count: 0 };
        const count = extractHeaderCount(data);
        if (count > 0) return { count };
      } catch {}
    }
    return { count: readReportedCount() };
  }

  function getConfig() {
    const y = pageWin.ytcfg;
    const get = (k) => (y && typeof y.get === 'function' ? y.get(k) : y && y.data_ ? y.data_[k] : undefined);
    const ctx = get('INNERTUBE_CONTEXT');
    const key = get('INNERTUBE_API_KEY');
    if (!ctx || !key) return null;
    return { ctx: ctx, key: key, version: (ctx.client && ctx.client.clientVersion) || '2.20250101.00.00' };
  }

  async function youtubePost(cfg, endpoint, payload, signal) {
    const res = await nativeFetch(location.origin + '/youtubei/v1/' + endpoint +
      '?key=' + encodeURIComponent(cfg.key) + '&prettyPrint=false', {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Youtube-Client-Name': '1', 'X-Youtube-Client-Version': cfg.version },
      body: JSON.stringify({ context: cfg.ctx, ...payload }),
    });
    if (!res.ok) {
      const error = new Error('HTTP ' + res.status + ' on /' + endpoint);
      error.status = res.status;
      throw error;
    }
    return res.json();
  }

  function fetchPage(cfg, token, endpoint, signal) {
    return youtubePost(cfg, endpoint || defaultEndpoint(), { continuation: token }, signal);
  }

  function run(background) {
    syncCollectionSource();
    if (activeCollection) return activeCollection.promise;
    const job = { controller: new AbortController(), reason: '', source: collectionSource, background };
    activeCollection = job;
    job.promise = collectComments(job).finally(() => {
      if (activeCollection === job) activeCollection = null;
    });
    return job.promise;
  }

  function stopCollection(reason = 'stopped') {
    if (!activeCollection || activeCollection.controller.signal.aborted) return;
    activeCollection.reason = reason;
    state.aborted = reason === 'stopped';
    state.statusText = reason === 'stopped' ? 'stopping…' : reason;
    activeCollection.controller.abort(new Error(reason));
    updateProgressUI();
  }

  function isCurrentCollection(job) {
    return activeCollection === job && job.source === sourceKey();
  }

  function pickTopOrPriorityJob() {
    if (state.priorityQueue.length) return state.priorityQueue.shift();
    let index = state.queue.findIndex((entry) => entry.isSort);
    if (index < 0) index = state.queue.findIndex((entry) => !entry.parent);
    if (index < 0) return null;
    return state.queue.splice(index, 1)[0];
  }

  function pickReplyJob() {
    if (state.priorityQueue.length) return state.priorityQueue.shift();
    const index = state.queue.findIndex((entry) => !!entry.parent);
    if (index < 0) return null;
    return state.queue.splice(index, 1)[0];
  }

  function extendBudget() {
    if (state.attempts < state.maxRequests) return true;
    if (state.attempts - state.lastGainAt >= 20 || state.maxRequests >= MAX_CEILING) return false;
    state.maxRequests = Math.min(state.maxRequests + 200, MAX_CEILING);
    return true;
  }

  async function fetchContinuation(cfg, entry, signal) {
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const waitMs = state.rateLimitedUntil - Date.now();
      if (waitMs > 0) await sleep(Math.min(waitMs, 5000), signal);
      if (!extendBudget()) throw new Error('request budget reached');
      state.attempts++;
      const controller = new AbortController();
      const cancel = () => controller.abort(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      const timeout = setTimeout(() => controller.abort(new Error('page request timed out')), PAGE_TIMEOUT_MS);
      try {
        const data = await fetchPage(cfg, entry.token, entry.endpoint, controller.signal);
        controller.signal.throwIfAborted();
        return data;
      } catch (failure) {
        signal.throwIfAborted();
        const error = controller.signal.aborted ? controller.signal.reason : failure;
        if (error.status === 429) {
          state.rateLimitedUntil = Math.max(state.rateLimitedUntil, Date.now() + 2500 * attempt);
        }
        const retryable = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
        if (!retryable || attempt >= MAX_PAGE_ATTEMPTS) throw error;
        state.errors.push('Retry ' + attempt + ' on /' + entry.endpoint + ': ' + error.message);
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
      }
      const backoff = Math.min(8000, 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 180));
      await sleep(backoff, signal);
    }
  }

  function queueReplyFallback(data, entry) {
    (function sweep(node, depth) {
      if (!node || typeof node !== 'object' || depth > 60) return;
      const endpoint = node.continuationEndpoint || node.buttonRenderer?.command || node;
      const continuation = endpoint.continuationCommand;
      if (continuation && typeof continuation.token === 'string') {
        pushToken(continuation.token, entry.parent, endpointOf(endpoint, entry.endpoint));
      }
      for (const key in node) {
        if (key !== 'continuationEndpoint' && key !== 'continuationCommand') sweep(node[key], depth + 1);
      }
    })(data, 0);
  }

  async function processEntry(cfg, job, entry, signal) {
    const parentId = entry.parent || null;
    if (parentId) {
      state.activeReplyFetches.set(parentId, (state.activeReplyFetches.get(parentId) || 0) + 1);
    }
    try {
      const alreadySwitched = state.switchedFromTop;
      const data = await fetchContinuation(cfg, entry, signal);
      signal.throwIfAborted();
      if (!isCurrentCollection(job)) return { added: 0, emptyReply: false };
      const items = continuationItems(data);
      const hasComments = commentMutations(data).some((m) => m?.payload?.commentEntityPayload?.properties?.commentId);
      const hasCommentItems = items.some((item) => item?.commentThreadRenderer || item?.commentViewModel
        || item?.commentRenderer || item?.commentsHeaderRenderer || item?.continuationItemRenderer);
      const hasCommentTarget = (data.onResponseReceivedEndpoints || []).some((response) =>
        Object.values(response).some((action) => Array.isArray(action?.continuationItems)
          && /comment/i.test(action.targetId || ''))
      );
      const emptyReply = isEmptyReplyPage(data, parentId);
      if (!hasComments && !hasCommentItems && !hasCommentTarget && !emptyReply) {
        if (parentId) {
          // A deleted/hidden reply thread should not abort the entire collection.
          state.errors.push('Skipped empty reply thread on /' + entry.endpoint);
          state.seenTokens.add(entry.key);
          state.queuedKeys.delete(entry.key);
          return { added: 0, emptyReply: true };
        }
        throw new Error('unexpected comment response on /' + entry.endpoint);
      }

      if (entry.isSort) state.sortConfirmed = true;
      const previousSort = !parentId && !entry.isSort && !alreadySwitched && state.switchedFromTop;
      const added = ingest(data, parentId, entry.endpoint, previousSort, items);
      if (!parentId && entry.thenSwitchTo) {
        const topOpt = entry.thenSwitchTo;
        const nextNewest = state.queue.find((item) => !item.parent && !item.isSort);
        if (nextNewest) {
          state.fallbackNewestToken = { token: nextNewest.token, endpoint: nextNewest.endpoint, title: 'Newest first' };
        }
        for (const q of state.queue) {
          if (q.parent) continue;
          state.seenTokens.add(q.key);
          state.queuedKeys.delete(q.key);
        }
        state.queue = state.queue.filter((q) => q.parent);
        const topKey = tokenKey(topOpt.endpoint, topOpt.token);
        state.seenTokens.delete(topKey);
        state.queuedKeys.add(topKey);
        state.switchedFromTop = false;
        state.skipInitialTopPage = false;
        state.queue.unshift({ key: topKey, token: topOpt.token, parent: null, endpoint: topOpt.endpoint, isSort: true });
      }
      if (parentId) queueReplyFallback(data, entry);
      state.requests++;
      state.seenTokens.add(entry.key);
      state.queuedKeys.delete(entry.key);
      if (added) state.lastGainAt = state.attempts;
      if (state.incremental && state.overlapReached) {
        const expected = expectedNewComments();
        if (expected === 0 || state.comments.size >= expected) purgeTopQueue();
      }
      return { added, emptyReply };
    } finally {
      if (parentId) {
        const nextCount = Math.max(0, (state.activeReplyFetches.get(parentId) || 1) - 1);
        if (nextCount === 0) state.activeReplyFetches.delete(parentId);
        else state.activeReplyFetches.set(parentId, nextCount);
        finishReplyTokenForParent(parentId, entry);
      }
    }
  }

  async function collectComments(job) {
    if (state.limitReached) {
      state.result = { status: 'partial', reason: 'Comment export reached its size limit' };
      return state.result;
    }
    if (state.result.status === 'complete' && !state.queue.length && !state.priorityQueue.length) return state.result;

    const signal = job.controller.signal;
    const deadline = setTimeout(() => {
      if (isCurrentCollection(job)) stopCollection('time limit reached');
    }, DEADLINE_MINUTES * 60000);
    state.running = true;
    state.aborted = false;
    state.phase = 'top';
    state.requests = 0;
    state.attempts = 0;
    state.lastGainAt = 0;
    state.errors = [];
    state.startedAt = new Date();
    state.result = { status: 'running', reason: 'collection in progress' };
    state.statusText = 'starting…';
    resetMetadata();
    state.reported = state.incremental ? 0 : (readReportedCount() || state.reported);
    state.maxRequests = computeBudget(state.reported);

    let entry = null;
    let stopReason = '';
    let idle = 0;
    let commentsDisabled = false;
    let confirmedZero = false;
    async function seedFromLiveEndpoint(cfg) {
      if (collectionSource.startsWith('video:')) {
        const freshData = await youtubePost(cfg, 'next', { videoId: collectionSource.slice(6) }, signal);
        if (!isCurrentCollection(job)) return { attempted: true, aborted: true };
        if (detectCommentsDisabled(freshData)) commentsDisabled = true;
        const headerCount = extractHeaderCount(freshData);
        if (headerCount > 0) state.reported = headerCount;
        const freshTokens = extractCommentTokensFromData(freshData, 'next');
        if (freshTokens.length) {
          savedSeedToken = { ...freshTokens[0], fromLive: true, fetchedAt: Date.now() };
          for (const token of freshTokens) pushToken(token.token, token.parent, token.endpoint);
          const detected = detectSort(freshData, 'next');
          if (detected) state.detectedSortOpts = detected;
          if (!state.sortRequested && detected) applySortSwitch(detected);
        } else if (!commentsDisabled && headerCount === 0) {
          confirmedZero = true;
        }
        return { attempted: true, aborted: false };
      }
      if (collectionSource.startsWith('post:')) {
        const browseEp = findPostBrowseEndpoint();
        if (!browseEp) return { attempted: false, aborted: false };
        const freshData = await youtubePost(cfg, 'browse', browseEp, signal);
        if (!isCurrentCollection(job)) return { attempted: true, aborted: true };
        if (detectCommentsDisabled(freshData)) commentsDisabled = true;
        const headerCount = extractHeaderCount(freshData);
        if (headerCount > 0) state.reported = headerCount;
        const freshTokens = extractCommentTokensFromData(freshData, 'browse');
        if (freshTokens.length) {
          savedSeedToken = { ...freshTokens[0], fromLive: true, fetchedAt: Date.now() };
          for (const token of freshTokens) pushToken(token.token, token.parent, token.endpoint);
          const detected = detectSort(freshData, 'browse');
          if (detected) state.detectedSortOpts = detected;
          if (!state.sortRequested && detected) applySortSwitch(detected);
        } else if (!commentsDisabled && headerCount === 0) {
          confirmedZero = true;
        }
        return { attempted: true, aborted: false };
      }
      return { attempted: false, aborted: false };
    }
    try {
      const cfg = getConfig();
      if (!cfg) throw new Error('could not read ytcfg — reload the page');

      const hasRecentLiveSeed = () => !!savedSeedToken?.fromLive && Date.now() - (savedSeedToken.fetchedAt || 0) < 120000;
      if (state.incremental) {
        // Incremental refresh must never reuse stale page-load ytInitialData tokens when live tokens can be fetched.
        let liveError = null;
        let liveOutcome = { attempted: false, aborted: false };
        try {
          liveOutcome = await seedFromLiveEndpoint(cfg);
          if (liveOutcome.aborted) return;
        } catch (error) {
          signal.throwIfAborted();
          liveError = error;
        }
        if (!state.queue.length && !commentsDisabled && !confirmedZero && hasRecentLiveSeed()) {
          pushToken(savedSeedToken.token, savedSeedToken.parent, savedSeedToken.endpoint);
        }
        if (!state.queue.length && !commentsDisabled && !confirmedZero && !liveOutcome.attempted) {
          seedFromInitialData();
          if (!state.queue.length && savedSeedToken) {
            pushToken(savedSeedToken.token, savedSeedToken.parent, savedSeedToken.endpoint);
          }
        }
        if (!state.queue.length && !commentsDisabled && !confirmedZero && liveError) {
          throw liveError;
        }
      } else {
        // Seed tokens without scrolling the YouTube page whenever initial data or a cached seed is available.
        const initial = findInitialSeedTokens();
        if (initial.data && detectCommentsDisabled(initial.data)) commentsDisabled = true;
        if (!state.queue.length && savedSeedToken?.fromLive) {
          pushToken(savedSeedToken.token, savedSeedToken.parent, savedSeedToken.endpoint);
        }
        if (!state.queue.length) seedFromInitialData();
        if (!state.queue.length && savedSeedToken) {
          pushToken(savedSeedToken.token, savedSeedToken.parent, savedSeedToken.endpoint);
        }
        if (!state.queue.length) {
          try {
            const liveOutcome = await seedFromLiveEndpoint(cfg);
            if (liveOutcome.aborted) return;
          } catch (error) {
            signal.throwIfAborted();
          }
        }
        if (!job.background && !commentsDisabled && !state.queue.length && !state.comments.size) {
          const section = document.querySelector('ytd-comment-section-renderer, #comments');
          if (section) section.scrollIntoView({ block: 'center' });
          else window.scrollTo(0, document.body.scrollHeight);
          await sleep(2200, signal);
          if (!isCurrentCollection(job)) return;
          if (!state.queue.length) {
            window.scrollBy(0, 600);
            await sleep(2000, signal);
          }
          if (!state.queue.length) seedFromInitialData();
        }
      }

      if (!isCurrentCollection(job)) return;
      if (!state.queue.length && !state.priorityQueue.length) {
        if (commentsDisabled || confirmedZero || (!state.incremental && state.reported === 0 && !state.comments.size)) {
          state.phase = 'idle';
          state.running = false;
          state.result = {
            status: 'complete',
            reason: commentsDisabled ? 'Comments are turned off' : 'No comments available',
            empty: true,
          };
          state.statusText = state.result.reason;
          updateProgressUI(true);
          return state.result;
        }
        throw new Error(state.incremental
          ? 'no fresh comment tokens found — reload or retry'
          : 'no comment tokens found — scroll to the comments, then retry');
      }

      // Collect top-level comments then replies. If oversized Top-comments sort exhausts early
      // (YouTube caps Top-sort pagination far below total reportedCount), seamlessly continue with
      // Newest-first in pass 2 to fill the user's configured budget without losing Top comments.
      for (let pass = 0; pass < 2; pass++) {
        // Phase 1: Collect ALL top-level comments first (interrupting immediately for user-clicked reply threads).
        state.phase = 'top';
        while (state.priorityQueue.length || state.queue.some((item) => !item.parent || item.isSort)) {
          signal.throwIfAborted();
          if (!isCurrentCollection(job)) return;
          entry = pickTopOrPriorityJob();
          if (!entry) break;
          const isPriorityReply = !!entry.parent;
          const parentId = entry.parent;
          let outcome;
          try {
            outcome = await processEntry(cfg, job, entry, signal);
          } catch (err) {
            if (isPriorityReply && !signal.aborted && err?.message !== 'request budget reached') {
              state.failedReplyParents.add(parentId);
              state.errors.push('Reply thread skipped: ' + (err?.message || err));
              state.seenTokens.add(entry.key);
              state.queuedKeys.delete(entry.key);
              entry = null;
              flushStreamBatch(true, [parentId]);
              continue;
            }
            throw err;
          }
          entry = null;
          if (!isCurrentCollection(job)) return;
          const completed = isPriorityReply && state.completedReplyParents.has(parentId) ? [parentId] : null;
          flushStreamBatch(isPriorityReply, completed);
          if (!isPriorityReply) {
            // Do not count sort-switch overlap pages as idle failures.
            idle = outcome.added || outcome.emptyReply || state.switchedFromTop ? 0 : idle + 1;
          }
          updateProgressUI();
          if (state.limitReached) {
            stopReason = 'Comment export reached its size limit';
            break;
          }
          const idleLimit = state.incremental && state.overlapReached ? 30 : 25;
          if (idle > idleLimit && state.queue.some((item) => !item.parent)) {
            stopReason = 'no new comments in ' + (idleLimit + 1) + ' consecutive pages';
            break;
          }
          if (state.priorityQueue.length || state.queue.some((item) => !item.parent || item.isSort)) {
            await paceDelay(isPriorityReply ? 25 : DELAY_MS, signal);
          }
        }
        flushStreamBatch(true);

        // Phase 2: Fetch all remaining reply threads concurrently for dramatically faster completion.
        if (!stopReason && !state.limitReached && (state.priorityQueue.length || state.queue.some((item) => !!item.parent))) {
          state.phase = 'replies';
          updateProgressUI(true);
          const workerLoop = async (workerIdx) => {
            while (!stopReason && !state.limitReached) {
              signal.throwIfAborted();
              if (!isCurrentCollection(job)) return;
              // Scale down concurrency briefly when YouTube signals 429 rate limiting.
              if (workerIdx >= 2 && Date.now() < state.rateLimitedUntil) {
                await sleep(600, signal);
                continue;
              }
              const next = pickReplyJob();
              if (!next) {
                // Wait briefly if another worker might discover a nested "Show more replies" continuation.
                if (state.activeReplyFetches.size > 0) {
                  await sleep(120, signal);
                  continue;
                }
                return;
              }
              const parentId = next.parent;
              const wasPrioritized = state.prioritizedParents.has(parentId);
              try {
                await processEntry(cfg, job, next, signal);
              } catch (err) {
                if (signal.aborted || !isCurrentCollection(job) || err?.message === 'request budget reached') {
                  if (!state.seenTokens.has(next.key)) state.queue.unshift(next);
                  throw err;
                }
                // Single reply thread failure logs a warning and continues collecting remaining replies.
                state.failedReplyParents.add(parentId);
                state.errors.push('Reply thread skipped: ' + (err?.message || err));
                state.seenTokens.add(next.key);
                state.queuedKeys.delete(next.key);
              }
              if (!isCurrentCollection(job)) return;
              const doneParents = state.completedReplyParents.has(parentId) ? [parentId] : null;
              flushStreamBatch(wasPrioritized, doneParents);
              updateProgressUI();
              if (state.limitReached) {
                stopReason = 'Comment export reached its size limit';
                return;
              }
              if (state.priorityQueue.length || state.queue.length) {
                await paceDelay(wasPrioritized ? 20 : 40, signal);
              }
            }
          };
          const workerCount = Math.min(REPLY_CONCURRENCY, Math.max(1, state.priorityQueue.length + state.queue.length));
          await Promise.all(Array.from({ length: workerCount }, (_, idx) => workerLoop(idx)));
        }
        flushStreamBatch(true);

        const canFallbackToNewest = pass === 0 && !stopReason && !state.limitReached
          && !state.incremental && !state.directExport
          && !!state.fallbackNewestToken && !state.fallbackNewestUsed
          && state.commentBytes < state.limitBytes * 0.9
          && state.comments.size < state.maxComments
          && state.reported > state.comments.size * 1.25;
        if (!canFallbackToNewest) break;
        const fb = state.fallbackNewestToken;
        state.fallbackNewestUsed = true;
        state.fallbackNewestToken = null;
        const fbKey = tokenKey(fb.endpoint, fb.token);
        state.seenTokens.delete(fbKey);
        state.queuedKeys.add(fbKey);
        state.switchedFromTop = true;
        state.queue.unshift({ key: fbKey, token: fb.token, parent: null, endpoint: fb.endpoint, isSort: true });
        state.sortApplied = state.sortApplied
          ? state.sortApplied + ' + ' + (fb.title || 'Newest first')
          : (fb.title || 'Newest first');
        idle = 0;
      }
    } catch (error) {
      if (!isCurrentCollection(job)) return;
      stopReason = job.reason || error.message || String(error);
      if (entry && !state.seenTokens.has(entry.key)) state.queue.unshift(entry);
      if (!job.reason) state.errors.push(stopReason);
    } finally {
      clearTimeout(deadline);
      if (isCurrentCollection(job)) {
        state.running = false;
        state.phase = 'idle';
        if (!stopReason && state.failedReplyParents.size) {
          stopReason = 'Could not load replies for ' + state.failedReplyParents.size + ' thread(s). Refresh to retry.';
        }
        const isEmpty = !stopReason && job.reason !== 'stopped' && state.comments.size === 0 && !state.incremental;
        const status = job.reason === 'stopped' ? 'stopped' : stopReason
          ? (state.comments.size ? 'partial' : 'error')
          : 'complete';
        state.result = {
          status,
          reason: stopReason || (isEmpty ? (commentsDisabled ? 'Comments are turned off' : 'No comments available') : 'continuations exhausted'),
          ...(isEmpty ? { empty: true } : {}),
        };
        state.statusText = status + ' · ' + summary()
          + (stopReason ? ' · ' + stopReason : '')
          + (state.sortConfirmed ? ' · sorted by ' + state.sortApplied : '');
        updateProgressUI(true);
      }
    }
    return isCurrentCollection(job) ? state.result : undefined;
  }

  function collectionReport() {
    const pendingPages = state.queuedKeys.size;
    const result = state.result;
    if (result.status === 'complete' && pendingPages) {
      return { status: 'partial', reason: 'additional continuations are queued', pendingPages };
    }
    const status = result.status === 'running' || result.status === 'idle' ? 'partial' : result.status;
    return {
      ...result, status, pendingPages, limitReached: state.limitReached,
      ...(state.failedReplyParents.size ? { failedReplyParents: [...state.failedReplyParents] } : {}),
    };
  }

  function counts() {
    return { top: state.collectedTops, replies: state.collectedReplies, total: state.collectedTotal };
  }

  function summary() {
    const c = counts();
    return c.top + ' comments · ' + c.replies + ' replies · ' + state.requests + ' pages';
  }

  function progressPercent() {
    if (!state.reported) return 0;
    const pct = Math.round((state.collectedTotal / state.reported) * 100);
    if (state.running) return Math.max(0, Math.min(99, pct));
    return state.collectedTotal ? Math.min(100, Math.max(1, pct)) : 0;
  }

  // ------------------------------------------------------------------ metadata
  function runsToText(o) {
    if (!o) return '';
    if (typeof o === 'string') return o;
    if (o.simpleText) return o.simpleText;
    if (o.runs) return o.runs.map((r) => r.text || '').join('');
    return '';
  }

  function toInt(v) {
    const n = parseInt(String(v == null ? '' : v).replace(/[^\d]/g, ''), 10);
    return isNaN(n) ? 0 : n;
  }

  function readVideoLikeCount() {
    const nodes = Array.from(
      document.querySelectorAll('like-button-view-model button, #segmented-like-button button, ytd-segmented-like-dislike-button-renderer button, ytd-toggle-button-renderer button')
    );
    for (const b of nodes) {
      const label = b.getAttribute('aria-label') || b.getAttribute('title') || '';
      const m = /(?:along with|with)\s+([\d,.]+\s*[KMB]?)/i.exec(label);
      if (m) return parseCountText(m[1]);
      const t = (b.textContent || '').trim();
      if (/^[\d,.]+\s*[KMB]?$/.test(t)) return parseCountText(t);
    }
    return 0;
  }

  function findPostData() {
    const key = sourceKey();
    let found = null;
    (function walk(node, depth) {
      if (found || !node || typeof node !== 'object' || depth > 40) return;
      const post = node.backstagePostRenderer || node.postRenderer;
      if (post && (post.contentText || post.backstageAttachment || post.postAttachment)
        && (!key.startsWith('post:') || 'post:' + post.postId === key)) {
        found = post;
        return;
      }
      for (const k in node) walk(node[k], depth + 1);
    })(pageWin.ytInitialData, 0);
    return found;
  }

  function readJsonScriptById(id) {
    try {
      const el = pageDoc.getElementById(id);
      if (el?.textContent) return JSON.parse(el.textContent);
    } catch {}
    return null;
  }

  function watchResponseFor(videoId) {
    if (!videoId) return null;
    const app = pageDoc.querySelector('ytd-app')?.data;
    const watch = pageDoc.querySelector('ytd-watch-flexy[video-id]')?.data;
    const candidates = [app?.response, watch, pageWin.ytInitialData];
    const hit = candidates.find((response) =>
      response?.currentVideoEndpoint?.watchEndpoint?.videoId === videoId
    );
    if (hit) return hit;
    const scriptData = readJsonScriptById('yt-initial-data');
    return scriptData?.currentVideoEndpoint?.watchEndpoint?.videoId === videoId ? scriptData : null;
  }

  function playerResponseFor(videoId) {
    if (!videoId) return null;
    let moviePlayerResp = null;
    try {
      const player = pageDoc.querySelector('ytd-watch-flexy #movie_player') || pageDoc.getElementById('movie_player');
      moviePlayerResp = player?.getPlayerResponse?.() || null;
    } catch {}
    const candidates = [
      pageDoc.querySelector('ytd-app')?.data?.playerResponse,
      moviePlayerResp,
      pageWin.ytInitialPlayerResponse,
    ];
    const hit = candidates.find((response) => response?.videoDetails?.videoId === videoId);
    if (hit) return hit;
    const scriptResp = readJsonScriptById('yt-initial-player-response');
    return scriptResp?.videoDetails?.videoId === videoId ? scriptResp : null;
  }

  function detectVideoType(videoId) {
    if (!videoId) {
      return {
        type: 'unknown', chat: 'unknown', hasChat: false, chatIsReplay: false,
        chatDisplayState: 'unknown', chatOpenOnLoad: false,
        isLiveNow: false, isUpcoming: false, isLiveContent: false,
        isPremiere: false, isPremiereNow: false, wasBroadcast: false,
      };
    }
    const pr = playerResponseFor(videoId);
    const initialData = watchResponseFor(videoId);
    const vd = pr && typeof pr === 'object' ? pr.videoDetails : null;
    const mf = pr?.microformat?.playerMicroformatRenderer || null;
    const lbd = mf?.liveBroadcastDetails && typeof mf.liveBroadcastDetails === 'object' ? mf.liveBroadcastDetails : null;
    const hasPlayer = Boolean((vd && typeof vd === 'object') || lbd);
    const isLiveNow = Boolean(lbd?.isLiveNow || vd?.isLive);
    const isUpcoming = Boolean(vd?.isUpcoming);
    const isLiveContent = Boolean(vd?.isLiveContent);
    const wasBroadcast = Boolean(lbd);
    const isPremiereNow = (isLiveNow || isUpcoming) && !isLiveContent;
    let type = 'unknown';
    if (hasPlayer) {
      if (isLiveNow) type = isLiveContent ? 'live-stream' : 'live-premiere';
      else if (isUpcoming) type = isLiveContent ? 'upcoming-stream' : 'upcoming-premiere';
      else if (wasBroadcast) type = isLiveContent ? 'past-live-stream' : 'past-premiere';
      else if (isLiveContent) type = 'past-live-stream';
      else type = 'standard';
    }
    const isPremiere = type.includes('premiere');
    const isPastOrStandard = type === 'past-live-stream' || type === 'past-premiere' || type === 'standard';
    let chat = 'unknown';
    let hasChat = false;
    let chatIsReplay = false;
    let chatDisplayState = 'unknown';
    let chatOpenOnLoad = false;
    if (initialData && typeof initialData === 'object') {
      const chatRenderer = initialData?.contents?.twoColumnWatchNextResults?.conversationBar?.liveChatRenderer || null;
      if (chatRenderer && typeof chatRenderer === 'object') {
        chatIsReplay = chatRenderer.isReplay === true;
        chat = chatIsReplay ? 'replay' : 'live';
        hasChat = true;
        const rawDisplay = typeof chatRenderer.initialDisplayState === 'string' ? chatRenderer.initialDisplayState : '';
        if (rawDisplay === 'LIVE_CHAT_DISPLAY_STATE_COLLAPSED') chatDisplayState = 'collapsed';
        else if (rawDisplay === 'LIVE_CHAT_DISPLAY_STATE_EXPANDED') chatDisplayState = 'expanded';
        else chatDisplayState = chatIsReplay || isPastOrStandard ? 'collapsed' : 'expanded';
        chatOpenOnLoad = !chatIsReplay && !isPastOrStandard && chatDisplayState === 'expanded';
      } else {
        chat = 'none';
        chatDisplayState = 'none';
      }
    }
    return {
      type, chat, hasChat, chatIsReplay, chatDisplayState, chatOpenOnLoad,
      isLiveNow, isUpcoming, isLiveContent,
      isPremiere, isPremiereNow, wasBroadcast,
    };
  }

  let videoTypeTimer = null;
  function publishVideoType(attempt = 0) {
    clearTimeout(videoTypeTimer);
    videoTypeTimer = null;
    const key = collectionSource;
    if (!key.startsWith('video:')) return;
    const info = detectVideoType(key.slice(6));
    const needsRetry = (info.type === 'unknown' || info.chat === 'unknown') && attempt < 5;
    send({ event: 'video-type', key, videoType: { ...info, final: !needsRetry } });
    if (needsRetry) {
      const delays = [250, 500, 900, 1400, 2200];
      videoTypeTimer = setTimeout(() => {
        if (collectionSource === key) publishVideoType(attempt + 1);
      }, delays[attempt] || 1500);
    }
  }

  function watchTitleFor(videoId) {
    const title = playerResponseFor(videoId)?.videoDetails?.title;
    if (title) return title;
    const response = watchResponseFor(videoId);
    const contents = response?.contents?.twoColumnWatchNextResults?.results?.results?.contents;
    const fromResponse = runsToText(contents?.find((item) => item.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer?.title);
    if (fromResponse) return fromResponse;
    try {
      const player = pageDoc.querySelector('ytd-watch-flexy #movie_player')?.getVideoData?.();
      if (player?.video_id === videoId) return player.title || '';
    } catch (e) {}
    const watch = document.querySelector('ytd-watch-flexy[video-id]');
    if (watch?.getAttribute('video-id') !== videoId) return '';
    return watch.querySelector('ytd-watch-metadata h1')?.textContent?.trim() || '';
  }

  function collectMetadata() {
    const isVideo = /^\/watch/.test(location.pathname);
    const meta = {
      kind: isVideo ? 'video' : 'post',
      url: canonicalSource(),
      id: '',
      channel: getChannel(),
      channelId: '',
      title: getTitle(),
      collectedAt: new Date().toISOString(),
    };

    try {
      if (isVideo) {
        meta.id = new URLSearchParams(location.search).get('v') || '';
        const pr = playerResponseFor(meta.id) || {};
        const vd = pr.videoDetails || {};
        const mf = (pr.microformat && pr.microformat.playerMicroformatRenderer) || {};

        if (vd.title) meta.title = vd.title;
        if (vd.author) meta.channel = String(vd.author).replace(/^@+/, '');
        meta.channelId = vd.channelId || mf.externalChannelId || '';
        meta.description = vd.shortDescription || '';
        if (!meta.description) {
          const d = document.querySelector('#description-inline-expander yt-attributed-string, #description yt-formatted-string, #description');
          if (d) meta.description = (d.textContent || '').trim();
        }
        meta.viewCount = toInt(vd.viewCount);
        meta.lengthSeconds = toInt(vd.lengthSeconds);
        meta.keywords = Array.isArray(vd.keywords) ? vd.keywords : [];
        meta.isLive = !!vd.isLiveContent;
        meta.category = mf.category || '';
        meta.uploadDate = mf.uploadDate || mf.publishDate || '';
        meta.publishDate = mf.publishDate || '';
        const thumbs = (vd.thumbnail && vd.thumbnail.thumbnails) || [];
        meta.thumbnail = thumbs.length ? thumbs[thumbs.length - 1].url : '';
        meta.likeCount = readVideoLikeCount();
        if (!meta.publishDate) {
          const info = document.querySelector('#info-strings yt-formatted-string, #info-strings');
          if (info) meta.publishDateText = (info.textContent || '').trim();
        }
      } else {
        const post = findPostData();
        if (post) {
          meta.id = post.postId || '';
          const author = runsToText(post.authorText).replace(/^@+/, '').trim();
          if (author) meta.channel = author;
          meta.text = runsToText(post.contentText);
          meta.publishedTime = runsToText(post.publishedTimeText);
          meta.likeCount = parseCountText(runsToText(post.voteCount));
          meta.images = [];
          meta.poll = null;

          const att = post.backstageAttachment || post.postAttachment || {};
          const single = att.backstageImageRenderer && att.backstageImageRenderer.image;
          if (single && single.thumbnails && single.thumbnails.length) {
            meta.images.push(single.thumbnails[single.thumbnails.length - 1].url);
          }
          const multi = att.postMultiImageRenderer;
          if (multi && Array.isArray(multi.images)) {
            for (const img of multi.images) {
              const th = img.image && img.image.thumbnails;
              if (th && th.length) meta.images.push(th[th.length - 1].url);
            }
          }
          const poll = att.backstagePollRenderer || att.pollRenderer;
          if (poll) {
            meta.poll = {
              totalVotes: parseCountText(runsToText(poll.totalVotes)),
              choices: (poll.choices || []).map((c) => ({
                text: runsToText(c.text),
                votes: parseCountText(runsToText(c.voteCount)),
              })),
            };
          }
          if (att.videoRenderer) {
            meta.video = {
              id: att.videoRenderer.videoId || '',
              title: runsToText(att.videoRenderer.title),
            };
          }
        }
        // DOM fallbacks (post data sometimes arrives after the initial payload)
        if (!meta.text) {
          const t = document.querySelector('ytd-post-renderer #content-text, #content-text');
          if (t) meta.text = (t.textContent || '').trim();
        }
        if (!meta.likeCount) {
          const v = document.querySelector('ytd-post-renderer #vote-count-middle, #vote-count-middle');
          if (v) meta.likeCount = parseCountText(v.textContent);
        }
        if (!meta.images) meta.images = [];
        if (!meta.images.length) {
          const imgs = Array.from(document.querySelectorAll('ytd-post-renderer img[src], ytd-backstage-image-renderer img[src]'))
            .map((i) => i.getAttribute('src'))
            .filter((u) => u && /^https?:/.test(u));
          meta.images = imgs.slice(0, 10);
        }
      }
    } catch (e) {
      meta.error = String((e && e.message) || e);
    }

    return meta;
  }

  let metadataCache = null;
  function metadataForExport() {
    syncCollectionSource();
    if (!metadataCache) metadataCache = collectMetadata();
    return metadataCache;
  }

  function resetMetadata() {
    metadataCache = null;
  }

  function canonicalSource() {
    const key = sourceKey();
    return 'https://www.youtube.com/' + (key.startsWith('video:') ? 'watch?v=' : 'post/') +
      encodeURIComponent(key.slice(key.indexOf(':') + 1));
  }

  function exportData() {
    return {
      source: canonicalSource(),
      metadata: metadataForExport(),
      exportedAt: new Date().toISOString(),
      startedAt: state.startedAt?.toISOString() || null,
      reportedCount: state.reported,
      ...(state.updatedReplyCounts && Object.keys(state.updatedReplyCounts).length
        ? { updatedReplyCounts: state.updatedReplyCounts } : {}),
      collection: collectionReport(),
      stats: { requests: state.requests, attempts: state.attempts, sort: state.sortConfirmed ? state.sortApplied : '', errors: [...state.errors] },
      comments: Array.from(state.comments.values()),
    };
  }

  function getChannel() {
    const candidates = [
      'ytd-video-owner-renderer #channel-name a',
      '#owner #channel-name a',
      'ytd-channel-name a',
      'ytd-post-renderer #author-text',
      '#author-text',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      const t = el && el.textContent ? el.textContent.trim() : '';
      if (t) return cleanLabel(t.replace(/^@+/, ''), 60);
    }
    return 'youtube';
  }

  function getTitle() {
    const key = sourceKey();
    const watchTitle = key.startsWith('video:') && watchTitleFor(key.slice(6));
    if (watchTitle) return cleanLabel(watchTitle, 90);
    const h1 = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1 yt-formatted-string, h1.title, h1');
    if (h1 && h1.textContent && h1.textContent.trim()) return cleanLabel(h1.textContent, 90);
    const og = document.querySelector('meta[property="og:title"]');
    if (og && og.content) return cleanLabel(og.content, 90);
    const doc = cleanLabel(document.title.replace(/^\(\d+\+?\)\s*/, '').replace(/\s*-\s*YouTube\s*$/, ''), 90);
    return doc || 'comments';
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function segmentsToTranscript(items) {
    const blocks = [];
    let current = null;
    for (const it of items || []) {
      const sec = parseTimestampToSeconds(it && it.time);
      if (sec === null) continue;
      const text = String((it && it.text) || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (!current || sec - current.start >= 30) {
        if (current) blocks.push(current);
        current = { start: sec, text: [text] };
      } else {
        current.text.push(text);
      }
    }
    if (current) blocks.push(current);
    return blocks
      .map((b) => {
        const m = Math.floor(b.start / 60);
        const sec = String(b.start % 60).padStart(2, '0');
        return '[' + m + ':' + sec + '] ' + b.text.join(' ');
      })
      .join('\n');
  }

  function findTranscriptButton() {
    const nodes = Array.from(document.querySelectorAll('button, ytd-button-renderer'));
    for (const el of nodes) {
      const label = ((el.textContent || '') + ' ' + ((el.getAttribute && el.getAttribute('aria-label')) || '')).trim();
      if (!/show transcript/i.test(label)) continue;
      // the control often sits in a collapsed description: hidden but still clickable
      return el.querySelector && el.querySelector('button') ? el.querySelector('button') : el;
    }
    return null;
  }

  function transcriptPanelEl() {
    return document.querySelector('ytd-engagement-panel-section-list-renderer[target-id*="transcript"]');
  }

  function readTranscriptSegments(panel) {
    return Array.from(panel.querySelectorAll('transcript-segment-view-model')).map((seg) => {
      const timeEl =
        seg.querySelector('.ytwTranscriptSegmentViewModelTimestamp') ||
        seg.querySelector('[class*="Timestamp"]') ||
        seg.querySelector('div');
      const textEl = seg.querySelector('span[role="text"]') || seg.querySelector('span') || seg;
      return {
        time: ((timeEl && timeEl.textContent) || '').trim(),
        text: ((textEl && textEl.textContent) || '').trim(),
      };
    });
  }

  function transcriptRequestFor(videoId) {
    const watch = pageDoc.querySelector('ytd-watch-flexy[video-id]');
    const responseId = watch?.data?.currentVideoEndpoint?.watchEndpoint?.videoId;
    if (watch?.getAttribute('video-id') === videoId && (!responseId || responseId === videoId)) {
      for (const button of watch.querySelectorAll('yt-button-view-model, ytd-button-renderer')) {
        const command = button.data?.command;
        if (!command) continue;
        for (const item of command.commandExecutorCommand?.commands || [command]) {
          const update = item?.updateEngagementPanelContentCommand;
          const panelId = update?.contentSourcePanelIdentifier?.tag;
          const params = update?.globalConfiguration?.params;
          if (typeof panelId === 'string' && /transcript/i.test(panelId) && typeof params === 'string' && params) {
            return { endpoint: 'get_panel', payload: { panelId, params } };
          }
        }
      }
    }

    const panels = watchResponseFor(videoId)?.engagementPanels || [];
    const panel = panels.map((item) => item.engagementPanelSectionListRenderer)
      .find((renderer) => renderer?.panelIdentifier === 'engagement-panel-searchable-transcript');
    const endpoint = panel?.content?.continuationItemRenderer?.continuationEndpoint?.getTranscriptEndpoint;
    return endpoint?.params ? { endpoint: 'get_transcript', payload: { params: endpoint.params } } : null;
  }

  function transcriptFromResponse(data) {
    const items = [];
    function visit(node, depth = 0) {
      if (!node || typeof node !== 'object' || depth > 25) return;
      const modern = node.transcriptSegmentViewModel;
      if (modern) {
        items.push({ time: modern.timestamp, text: runsToText(modern) });
        return;
      }
      const legacy = node.transcriptSegmentRenderer;
      if (legacy) {
        const time = runsToText(legacy.startTimeText) || formatDuration(Number(legacy.startMs) / 1000);
        items.push({ time, text: runsToText(legacy.snippet) });
        return;
      }
      for (const value of Object.values(node)) visit(value, depth + 1);
    }
    visit(data.content || data.actions || data.onResponseReceivedEndpoints);
    const text = segmentsToTranscript(items);
    return text ? { ok: true, text, segments: items.length } : null;
  }

  // Read the same data YouTube puts in its panel without opening it.
  // The DOM path is a fallback for watch pages using the older transcript UI.
  const transcriptSources = new WeakMap();

  async function fetchTranscript(signal) {
    signal?.throwIfAborted();
    const key = sourceKey();
    const initialPanel = transcriptPanelEl();
    const previous = initialPanel?.getAttribute('visibility');
    const previousSource = initialPanel && transcriptSources.get(initialPanel);
    const staleText = previousSource && previousSource !== key ? initialPanel.textContent : null;
    let concealment;
    let retry;
    try {
      function read() {
        if (sourceKey() !== key) throw new Error('video changed');
        const panel = transcriptPanelEl();
        if (!panel || (staleText !== null && panel === initialPanel && panel.textContent === staleText)) return null;
        const items = readTranscriptSegments(panel);
        const text = segmentsToTranscript(items);
        if (text) transcriptSources.set(panel, key);
        return text ? { ok: true, text, segments: items.length } : null;
      }
      const existing = read();
      if (existing) return existing;
      const cfg = getConfig();
      const request = key.startsWith('video:') && cfg && transcriptRequestFor(key.slice(6));
      if (request) {
        let result;
        let failure;
        try {
          const timeout = AbortSignal.timeout(10000);
          const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const data = await youtubePost(cfg, request.endpoint, request.payload, requestSignal);
          result = transcriptFromResponse(data);
        } catch (e) {
          signal?.throwIfAborted();
          failure = String(e.message || e);
        }
        if (sourceKey() !== key) return { ok: false, reason: 'video changed' };
        if (result) return result;
        if (request.endpoint === 'get_panel') return { ok: false, reason: failure || 'YouTube’s transcript request returned no captions' };
      }
      if (previous !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') {
        const button = await waitFor(findTranscriptButton, 8000, 400, signal);
        if (signal) signal.throwIfAborted();
        if (!button) return { ok: false, reason: 'no transcript available for this video' };
        if (sourceKey() !== key) return { ok: false, reason: 'video changed' };
        concealment = document.createElement('style');
        concealment.textContent = 'ytd-engagement-panel-section-list-renderer[target-id*="transcript"] {' +
          'position:absolute!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}';
        document.head.appendChild(concealment);
        button.click();
        retry = setTimeout(() => {
          if (signal?.aborted || sourceKey() !== key) return;
          if (transcriptPanelEl()?.getAttribute('visibility') !== 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') {
            button.closest?.('ytd-button-renderer')?.click();
          }
        }, 700);
      }
      return await waitFor(read, 12000, 250, signal) || { ok: false, reason: 'transcript panel produced no segments' };
    } catch (e) {
      if (signal) signal.throwIfAborted();
      return { ok: false, reason: String(e.message || e) };
    } finally {
      clearTimeout(retry);
      if (concealment) {
        const panel = sourceKey() === key ? transcriptPanelEl() : initialPanel;
        const close = panel?.querySelector('#visibility-button button, #close-button button, #visibility-button yt-icon-button')
          || panel?.querySelector('#visibility-button, #close-button');
        if (panel?.getAttribute('visibility') === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') close?.click();
        if (panel) {
          const restored = previous || 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN';
          if ('visibility' in panel) panel.visibility = restored;
          panel.setAttribute('visibility', restored);
        }
        concealment.remove();
      }
    }
  }

  let bridgePort = null;

  function send(message) {
    try { bridgePort?.postMessage(message); } catch {}
  }

  function updateProgressUI(force = false) {
    const now = Date.now();
    if (!force && state.running && now - lastProgress < 250) return;
    lastProgress = now;
    send({
      event: 'progress',
      key: collectionSource,
      progress: {
        running: state.running,
        phase: state.phase,
        ratio: progressPercent(),
        requests: state.requests,
        count: state.collectedTotal,
        reported: state.reported,
        status: state.result.status,
        reason: state.result.reason,
        empty: state.result.empty === true,
      },
    });
  }

  function handoffFinalizedChunks() {
    const transferId = crypto.randomUUID();
    const totalComments = state.comments.size;
    const totalChunks = Math.ceil(totalComments / FINALIZE_CHUNK_SIZE);
    let chunkIndex = 0;
    let slice = [];
    for (const compact of state.comments.values()) {
      slice.push(compact);
      if (slice.length >= FINALIZE_CHUNK_SIZE) {
        send({
          event: 'finalize-chunk',
          key: collectionSource,
          transferId,
          index: chunkIndex++,
          totalChunks,
          comments: slice,
        });
        slice = [];
      }
    }
    if (slice.length) {
      send({
        event: 'finalize-chunk',
        key: collectionSource,
        transferId,
        index: chunkIndex++,
        totalChunks,
        comments: slice,
      });
    }
    const avatarEntries = Object.entries(state.avatars);
    const avatarBatchSize = 10000;
    for (let i = 0; i < avatarEntries.length; i += avatarBatchSize) {
      send({
        event: 'finalize-avatars',
        key: collectionSource,
        transferId,
        avatars: Object.fromEntries(avatarEntries.slice(i, i + avatarBatchSize)),
      });
    }
    const meta = {
      source: canonicalSource(),
      metadata: metadataForExport(),
      exportedAt: new Date().toISOString(),
      startedAt: state.startedAt?.toISOString() || null,
      reportedCount: state.reported,
      ...(state.updatedReplyCounts && Object.keys(state.updatedReplyCounts).length
        ? { updatedReplyCounts: state.updatedReplyCounts } : {}),
      collection: collectionReport(),
      stats: { requests: state.requests, attempts: state.attempts, sort: state.sortConfirmed ? state.sortApplied : '', errors: [...state.errors] },
      totalComments,
      totalChunks: chunkIndex,
    };
    // Immediately free all retained comment and avatar structures in the YouTube page MAIN world.
    clearRetainedComments();
    return { transferId, meta };
  }

  // Decoupled streaming direct-export: ignores the in-panel byte/count cap, never retains
  // comments in state.comments, and streams each ~20-thread page + its replies straight out.
  async function runDirectExport(exportId) {
    syncCollectionSource();
    if (activeDirectExport) throw new Error('A direct export is already running.');
    const key = collectionSource;
    const controller = new AbortController();
    const signal = controller.signal;
    const job = { controller, key, exportId };
    activeDirectExport = job;
    const deadline = setTimeout(() => controller.abort(new Error('time limit reached')), DEADLINE_MINUTES * 60000);

    const seenIds = new Set();
    const failedReplyParents = new Set();
    const seenTokens = new Set();
    const queuedKeys = new Set();
    const topQueue = [];
    const errors = [];
    let requests = 0;
    let attempts = 0;
    let tops = 0;
    let replies = 0;
    let reported = readReportedCount();
    let sortRequested = false;
    let sortApplied = '';
    let sortConfirmed = false;
    let switchedFromTop = false;
    let rateLimitedUntil = 0;
    let lastProgAt = 0;
    const startedAt = new Date().toISOString();

    const enqueueTop = (tok, ep, isSort = false) => {
      if (!tok) return;
      const endpoint = ep || defaultEndpoint();
      const k = tokenKey(endpoint, tok);
      if (seenTokens.has(k) || queuedKeys.has(k)) return;
      queuedKeys.add(k);
      const item = { key: k, token: tok, endpoint, isSort };
      if (isSort) topQueue.unshift(item);
      else topQueue.push(item);
    };

    const fetchRetry = async (cfg, tok, ep) => {
      for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        const waitMs = rateLimitedUntil - Date.now();
        if (waitMs > 0) await sleep(Math.min(waitMs, 5000), signal);
        if (attempts >= MAX_CEILING) throw new Error('request budget reached');
        attempts++;
        const reqCtrl = new AbortController();
        const cancel = () => reqCtrl.abort(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        const timeout = setTimeout(() => reqCtrl.abort(new Error('page request timed out')), PAGE_TIMEOUT_MS);
        try {
          const data = await fetchPage(cfg, tok, ep, reqCtrl.signal);
          reqCtrl.signal.throwIfAborted();
          requests++;
          return data;
        } catch (failure) {
          signal.throwIfAborted();
          const err = reqCtrl.signal.aborted ? reqCtrl.signal.reason : failure;
          if (err.status === 429) rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + 2500 * attempt);
          const retryable = !err.status || err.status === 408 || err.status === 429 || err.status >= 500;
          if (!retryable || attempt >= MAX_PAGE_ATTEMPTS) throw err;
          errors.push('Retry ' + attempt + ' on /' + ep + ': ' + err.message);
        } finally {
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
        }
        await sleep(Math.min(8000, 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 180)), signal);
      }
    };

    const emitDirectProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastProgAt < 300) return;
      lastProgAt = now;
      const total = tops + replies;
      const ratio = reported > 0 ? Math.min(99, Math.max(0, Math.round((total / reported) * 100))) : 0;
      send({ event: 'direct-export-progress', key, exportId, ratio, count: total, reported });
    };

    const pickNewestSort = (data, ep) => {
      if (sortRequested) return;
      const opts = detectSort(data, ep);
      if (!opts) return;
      const newest = opts.find((o) => /new/i.test(o.title));
      if (!newest) return;
      sortRequested = true;
      if (newest.selected) {
        sortApplied = newest.title;
        sortConfirmed = true;
        return;
      }
      for (const q of topQueue) {
        seenTokens.add(q.key);
        queuedKeys.delete(q.key);
      }
      topQueue.length = 0;
      const k = tokenKey(newest.endpoint, newest.token);
      seenTokens.delete(k);
      switchedFromTop = true;
      enqueueTop(newest.token, newest.endpoint, true);
      sortApplied = newest.title;
    };

    const drainRepliesForBatch = async (cfg, replyJobs) => {
      const byParent = new Map();
      if (!replyJobs.length) return byParent;
      const localQueue = [...replyJobs];
      const localSeen = new Set();
      const worker = async (idx) => {
        while (localQueue.length) {
          signal.throwIfAborted();
          if (sourceKey() !== key) return;
          if (idx >= 2 && Date.now() < rateLimitedUntil) {
            await sleep(600, signal);
            continue;
          }
          const jobItem = localQueue.shift();
          if (!jobItem) return;
          const rk = tokenKey(jobItem.endpoint, jobItem.token);
          if (localSeen.has(rk)) continue;
          localSeen.add(rk);
          try {
            const data = await fetchRetry(cfg, jobItem.token, jobItem.endpoint);
            if (sourceKey() !== key) return;
            const parsed = parseMutations(data, jobItem.parent, false);
            if (!parsed.length && !isEmptyReplyPage(data, jobItem.parent) && !continuationItems(data).length) {
              throw new Error('Unexpected reply page');
            }
            for (const r of parsed) {
              if (seenIds.has(r.id)) continue;
              seenIds.add(r.id);
              replies++;
              if (!byParent.has(jobItem.parent)) byParent.set(jobItem.parent, []);
              byParent.get(jobItem.parent).push({
                id: r.id, parent: jobItem.parent, author: r.author, authorChannelId: r.authorChannelId,
                text: r.text, published: r.published, likes: r.likes, replyCount: r.replyCount,
                ...(r.hearted ? { hearted: true } : {}),
                ...(r.isCreator ? { isCreator: true } : {}),
                ...(r.edited ? { edited: true } : {}),
                ...(r.emotes ? { emotes: r.emotes } : {}),
              });
            }
            const items = continuationItems(data);
            for (const nextTok of collectTokens(items, jobItem.parent, jobItem.endpoint)) {
              const nk = tokenKey(nextTok.endpoint, nextTok.token);
              if (!localSeen.has(nk)) localQueue.push({ token: nextTok.token, parent: jobItem.parent, endpoint: nextTok.endpoint });
            }
            // Sweep fallback nested continuation tokens inside reply pages.
            (function sweep(node, depth) {
              if (!node || typeof node !== 'object' || depth > 50) return;
              const epObj = node.continuationEndpoint || node.buttonRenderer?.command || node;
              const cont = epObj.continuationCommand;
              if (cont && typeof cont.token === 'string') {
                const ep = endpointOf(epObj, jobItem.endpoint);
                const nk = tokenKey(ep, cont.token);
                if (!localSeen.has(nk)) localQueue.push({ token: cont.token, parent: jobItem.parent, endpoint: ep });
              }
              for (const fk in node) {
                if (fk !== 'continuationEndpoint' && fk !== 'continuationCommand') sweep(node[fk], depth + 1);
              }
            })(data, 0);
          } catch (err) {
            if (signal.aborted || err?.message === 'request budget reached') throw err;
            failedReplyParents.add(jobItem.parent);
            errors.push('Reply thread skipped: ' + (err?.message || err));
          }
          if (localQueue.length) await paceDelay(40, signal);
        }
      };
      const count = Math.min(REPLY_CONCURRENCY, Math.max(1, localQueue.length));
      await Promise.all(Array.from({ length: count }, (_, idx) => worker(idx)));
      return byParent;
    };

    try {
      const cfg = getConfig();
      if (!cfg) throw new Error('could not read ytcfg — reload the page');
      const initial = findInitialSeedTokens();
      for (const tok of initial.tokens) if (!tok.parent) enqueueTop(tok.token, tok.endpoint);
      if (!topQueue.length && savedSeedToken) enqueueTop(savedSeedToken.token, savedSeedToken.endpoint);
      if (!topQueue.length && key.startsWith('video:')) {
        const freshData = await youtubePost(cfg, 'next', { videoId: key.slice(6) }, signal);
        const headerCount = extractHeaderCount(freshData);
        if (headerCount > 0) reported = headerCount;
        for (const tok of extractCommentTokensFromData(freshData, 'next')) if (!tok.parent) enqueueTop(tok.token, tok.endpoint);
        pickNewestSort(freshData, 'next');
      } else if (!topQueue.length && key.startsWith('post:')) {
        const browseEp = findPostBrowseEndpoint();
        if (browseEp) {
          const freshData = await youtubePost(cfg, 'browse', browseEp, signal);
          const headerCount = extractHeaderCount(freshData);
          if (headerCount > 0) reported = headerCount;
          for (const tok of extractCommentTokensFromData(freshData, 'browse')) if (!tok.parent) enqueueTop(tok.token, tok.endpoint);
          pickNewestSort(freshData, 'browse');
        }
      }
      if (!topQueue.length) throw new Error('No comment tokens found to export.');

      send({
        event: 'direct-export-meta',
        key,
        exportId,
        meta: {
          source: canonicalSource(),
          metadata: metadataForExport(),
          startedAt,
          exportedAt: new Date().toISOString(),
          reportedCount: reported,
        },
      });

      let idle = 0;
      let stopReason = '';
      while (topQueue.length) {
        signal.throwIfAborted();
        if (sourceKey() !== key) throw new Error('YouTube source changed.');
        const pageJob = topQueue.shift();
        seenTokens.add(pageJob.key);
        queuedKeys.delete(pageJob.key);
        const alreadySwitched = switchedFromTop;
        const data = await fetchRetry(cfg, pageJob.token, pageJob.endpoint);
        if (sourceKey() !== key) throw new Error('YouTube source changed.');
        const headerCount = extractHeaderCount(data);
        if (headerCount > 0) reported = headerCount;
        if (!sortRequested) pickNewestSort(data, pageJob.endpoint);
        if (pageJob.isSort) sortConfirmed = true;
        const items = continuationItems(data);
        const previousSort = !pageJob.isSort && !alreadySwitched && switchedFromTop;
        const parsedTops = parseMutations(data, null, previousSort);
        const pageTops = [];
        for (const t of parsedTops) {
          if (seenIds.has(t.id)) continue;
          seenIds.add(t.id);
          tops++;
          pageTops.push({
            id: t.id, parent: null, author: t.author, authorChannelId: t.authorChannelId,
            text: t.text, published: t.published, likes: t.likes, replyCount: t.replyCount,
            ...(t.hearted ? { hearted: true } : {}),
            ...(t.isCreator ? { isCreator: true } : {}),
            ...(t.edited ? { edited: true } : {}),
            ...(t.emotes ? { emotes: t.emotes } : {}),
          });
        }
        const replyJobs = [];
        for (const tok of collectTokens(items, null, pageJob.endpoint)) {
          if (tok.parent) {
            replyJobs.push({ token: tok.token, parent: tok.parent, endpoint: tok.endpoint });
          } else if (!(previousSort && switchedFromTop)) {
            enqueueTop(tok.token, tok.endpoint);
          }
        }
        const repliesByParent = await drainRepliesForBatch(cfg, replyJobs);
        if (pageTops.length || repliesByParent.size) {
          const threads = [];
          const matchedParents = new Set();
          for (const top of pageTops) {
            matchedParents.add(top.id);
            threads.push({ top, replies: repliesByParent.get(top.id) || [] });
          }
          for (const [pid, orphanReplies] of repliesByParent.entries()) {
            if (!matchedParents.has(pid) && orphanReplies.length) {
              threads.push({ top: null, replies: orphanReplies });
            }
          }
          send({ event: 'direct-export-batch', key, exportId, threads });
          idle = 0;
        } else {
          idle = switchedFromTop ? 0 : idle + 1;
          if (idle > 25 && topQueue.length) {
            stopReason = 'no new comments in 26 consecutive pages';
            break;
          }
        }
        emitDirectProgress();
        if (topQueue.length) await paceDelay(DELAY_MS, signal);
      }
      emitDirectProgress(true);
      if (!stopReason && failedReplyParents.size) {
        stopReason = 'Could not load replies for ' + failedReplyParents.size + ' thread(s).';
      }
      return {
        pendingPages: topQueue.length,
        failedReplyParents: [...failedReplyParents],
        status: stopReason ? 'partial' : 'complete',
        reason: stopReason || 'continuations exhausted',
        tops,
        replies,
        requests,
        attempts,
        sort: sortConfirmed ? sortApplied : '',
        errors: errors.slice(0, 20),
        reportedCount: reported,
      };
    } finally {
      clearTimeout(deadline);
      seenIds.clear();
      seenTokens.clear();
      queuedKeys.clear();
      topQueue.length = 0;
      if (activeDirectExport === job) activeDirectExport = null;
    }
  }

  async function handle(message) {
    syncCollectionSource();
    if (message.key !== collectionSource || !/^(video|post):/.test(collectionSource)) throw new Error('YouTube source changed.');
    if (message.action === 'stop') {
      activeDirectExport?.controller.abort(new Error('stopped'));
      return stopCollection();
    }
    if (message.action === 'check-count') return checkReportedCount();
    if (message.action === 'video-type') {
      return collectionSource.startsWith('video:') ? detectVideoType(collectionSource.slice(6)) : null;
    }
    if (message.action === 'prioritize-replies') return prioritizeReplies(message.commentId);
    if (message.action === 'direct-export') {
      return runDirectExport(String(message.exportId || crypto.randomUUID()));
    }
    if (message.action === 'collect') {
      const incremental = message.refresh === true && Array.isArray(message.knownIds) && message.knownIds.length > 0;
      const limitMB = normalizeLimitMB(message.commentSizeLimitMB);
      const oversizedCollectSort = message.oversizedCollectSort === 'newest' ? 'newest' : 'top';
      const preferredSort = message.preferredSort === 'newest' ? 'newest' : 'top';
      if (!activeCollection) {
        const idlePrefsMismatch = state.result.status === 'idle' && (
          state.limitMB !== limitMB
          || state.oversizedCollectSort !== oversizedCollectSort
          || state.preferredSort !== preferredSort
        );
        if (message.fresh === true || incremental || state.comments.size === 0 || idlePrefsMismatch) {
          const reuseIdleOpts = !message.fresh && !incremental && state.result.status === 'idle' ? state.detectedSortOpts : null;
          const reuseIdleReported = !message.fresh && !incremental && state.result.status === 'idle' ? state.reported : 0;
          Object.assign(state, createCollectionState({ limitMB, oversizedCollectSort, preferredSort }));
          if (reuseIdleReported > 0) state.reported = reuseIdleReported;
          if (reuseIdleOpts) {
            state.detectedSortOpts = reuseIdleOpts;
            const exceedsCap = state.reported > 0 && state.oversizedThreshold > 0 && state.reported > state.oversizedThreshold;
            const wantTop = exceedsCap && state.oversizedCollectSort !== 'newest';
            const topOpt = reuseIdleOpts.find((o) => /top/i.test(o.title)) || reuseIdleOpts[0];
            const newestOpt = reuseIdleOpts.find((o) => /new/i.test(o.title)) || null;
            const wantFirstPageNewest = state.preferredSort === 'newest';
            if (wantTop && wantFirstPageNewest && newestOpt && topOpt && newestOpt.token !== topOpt.token) {
              applySortSwitch(reuseIdleOpts, { fromPageResponse: true });
            } else if (!wantTop && wantFirstPageNewest && newestOpt && !newestOpt.selected) {
              applySortSwitch(reuseIdleOpts, { fromPageResponse: true });
            } else if (wantTop && !wantFirstPageNewest && topOpt && !topOpt.selected) {
              applySortSwitch(reuseIdleOpts, { fromPageResponse: true });
            }
          }
          if (incremental) {
            const maxIds = state.maxComments;
            state.incremental = true;
            state.knownTopIds = new Set(message.knownIds.filter((id) => typeof id === 'string').slice(0, maxIds));
            const allIds = Array.isArray(message.knownAllIds) ? message.knownAllIds : message.knownIds;
            state.knownAllIds = new Set(allIds.filter((id) => typeof id === 'string').slice(0, maxIds));
            state.knownReplyCounts = new Map();
            if (message.knownReplyCounts && typeof message.knownReplyCounts === 'object') {
              for (const [id, count] of Object.entries(message.knownReplyCounts)) {
                const n = Math.floor(Number(count));
                if (Number.isFinite(n) && n > 0) state.knownReplyCounts.set(id, n);
              }
            }
            const baseline = Math.floor(Number(message.baselineCount));
            state.baselineCount = Number.isFinite(baseline) && baseline > 0 ? baseline : state.knownAllIds.size;
            const baseCount = Math.max(0, Math.floor(Number(message.baseCommentCount) || 0));
            const baseBytes = Math.max(0, Math.floor(Number(message.baseCommentBytes) || 0));
            state.baseCommentCount = Math.min(baseCount, state.maxComments);
            state.commentBytes = Math.min(baseBytes, state.limitBytes);
            state.updatedReplyCounts = Object.create(null);
          }
          resetMetadata();
        } else {
          state.limitMB = limitMB;
          state.limitBytes = limitMB * 1024 * 1024;
          state.maxComments = limitMB * 5000;
          state.oversizedThreshold = Math.min(state.maxComments, Math.floor(state.limitBytes / 320));
          state.oversizedCollectSort = oversizedCollectSort;
          state.preferredSort = preferredSort;
        }
      }
      const result = await run(message.background === true);
      if (message.key !== sourceKey()) throw new Error('YouTube source changed.');
      const hasExport = (state.comments.size > 0 || state.incremental) && result?.status !== 'stopped';
      if (!hasExport) return { result, incremental: state.incremental, transferId: '', meta: null };
      const { transferId, meta } = handoffFinalizedChunks();
      return { result, incremental: state.incremental, transferId, meta };
    }
    if (message.action === 'transcript') {
      transcriptController?.abort();
      const controller = new AbortController();
      transcriptController = controller;
      try { return await fetchTranscript(controller.signal); }
      finally { if (transcriptController === controller) transcriptController = null; }
    }
    throw new Error('Unknown collector action.');
  }

  function onBridgeInit(event) {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'ytct-page-init') return;
    const port = event.ports?.[0];
    if (!(port instanceof MessagePort)) return;
    window.removeEventListener('message', onBridgeInit);
    bridgePort = port;
    bridgePort.onmessage = ({ data: message }) => {
      if (!message || typeof message.id !== 'string') return;
      handle(message).then((value) => send({ id: message.id, key: message.key, value }),
        (error) => send({ id: message.id, key: message.key, error: String(error?.message || error).slice(0, 512) }));
    };
    bridgePort.postMessage({ event: 'ready' });
    publishVideoType(0);
  }
  window.addEventListener('message', onBridgeInit);
  window.postMessage({ channel: 'ytct-page-ready' }, location.origin);
  for (const event of ['yt-navigate-finish', 'yt-page-data-updated']) document.addEventListener(event, () => {
    syncCollectionSource();
    publishVideoType(0);
  });
})();
