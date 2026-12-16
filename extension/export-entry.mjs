const {
  DEFAULT_COMMENT_LIMIT_MB, compactAvatarUrl, maxCommentsForLimitMB, maxEntryBytesForLimitMB,
  markdownSourceKey, normalizeCommentSizeLimitMB, packComment, sanitizeName, sourceKey, sourceLink, unpackComment,
} = YTCT;
const cdn = new Set(['i.ytimg.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com']);
const text = (value, limit = 4096) => typeof value === 'string' ? value.slice(0, limit) : '';
const count = (value) => Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
const encoder = new TextEncoder();
const size = (value) => encoder.encode(JSON.stringify(value)).byteLength;

function isEmoteHost(hostname) {
  return cdn.has(hostname)
    || /^yt\d+\.ggpht\.com$/.test(hostname)
    || /^lh\d+\.googleusercontent\.com$/.test(hostname);
}

function emoteUrl(value) {
  try {
    const url = new URL(text(value, 2048));
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
    if (isEmoteHost(url.hostname)) return url.href;
    if (url.hostname === 'www.youtube.com' && /^\/s\/(?:gaming\/)?emoji\//.test(url.pathname)) return url.href;
    return '';
  } catch { return ''; }
}

function sanitizeEmotes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let n = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (n >= 40) break;
    const token = text(key, 80).trim();
    const url = emoteUrl(val);
    if (!token || !url) continue;
    out[token] = url;
    n++;
  }
  return n > 0 ? out : null;
}

function mediaUrl(value) {
  try {
    const url = new URL(text(value, 2048));
    if (url.protocol !== 'https:' || !cdn.has(url.hostname) || url.port || url.username || url.password) return '';
    return url.origin + url.pathname;
  } catch { return ''; }
}

export function sanitizeAvatars(raw, maxEntries = 250000) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = Object.create(null);
  let n = 0;
  for (const [channelId, val] of Object.entries(raw)) {
    if (n >= maxEntries) break;
    const cid = text(channelId, 128).trim();
    if (!cid || cid === '__proto__' || cid === 'constructor' || cid === 'prototype') continue;
    const comp = compactAvatarUrl(val);
    if (!comp) continue;
    out[cid] = comp;
    n++;
  }
  return n > 0 ? { ...out } : null;
}

export function normalizeComment(raw, avatars = null) {
  const comment = unpackComment(raw);
  if (!comment) return null;
  const id = text(comment.id, 256);
  if (!id || typeof comment.text !== 'string') return null;
  const cleanLikes = (Number.isFinite(comment.likes) ? String(comment.likes) : text(comment.likes, 64)).trim() || '0';
  const cleanReplyCount = (Number.isFinite(comment.replyCount) ? String(comment.replyCount) : text(comment.replyCount, 64)).trim();
  const emotes = sanitizeEmotes(comment.emotes);
  const seq = Number.isFinite(comment.seq) && comment.seq >= 0 ? Math.floor(comment.seq) : null;
  const authorChannelId = text(comment.authorChannelId, 128);
  const compAvatar = compactAvatarUrl(comment.avatar);
  if (compAvatar && authorChannelId && avatars) {
    if (!Object.hasOwn(avatars, authorChannelId)) avatars[authorChannelId] = compAvatar;
  }
  const published = text(comment.published, 512);
  return {
    id,
    parent: text(comment.parent, 256) || null,
    text: text(comment.text, 32768),
    author: text(comment.author, 512),
    authorChannelId,
    // Deduplicate channel-backed avatars into snapshot.avatars; retain inline avatar only when no channelId exists.
    ...(!authorChannelId && compAvatar ? { avatar: compAvatar } : {}),
    published,
    likes: cleanLikes,
    replyCount: cleanReplyCount,
    ...(seq !== null ? { seq } : {}),
    ...(comment.hearted === true ? { hearted: true } : {}),
    ...(comment.isCreator === true ? { isCreator: true } : {}),
    ...(comment.edited === true || /\(edited\)/i.test(published) ? { edited: true } : {}),
    ...(emotes ? { emotes } : {}),
  };
}

export function normalizeMetadata(input = {}, key) {
  const result = { kind: key.split(':')[0], id: key.split(':')[1], url: sourceLink(key).href };
  for (const name of ['title', 'channel', 'channelId', 'collectedAt', 'uploadDate', 'publishDate',
    'publishDateText', 'publishedTime', 'category']) result[name] = text(input[name], 512);
  for (const name of ['lengthSeconds', 'likeCount', 'viewCount']) result[name] = count(input[name]);
  for (const name of ['description', 'text']) result[name] = text(input[name], 32768);
  if (typeof input.isLive === 'boolean') result.isLive = input.isLive;
  if (Array.isArray(input.keywords)) result.keywords = input.keywords.slice(0, 100).map((word) => text(word, 256));
  if (input.video && typeof input.video === 'object') {
    result.video = { id: text(input.video.id, 80), title: text(input.video.title, 512) };
  }
  if (input.poll && Array.isArray(input.poll.choices)) {
    result.poll = {
      totalVotes: count(input.poll.totalVotes),
      choices: input.poll.choices.slice(0, 20).map((choice) => ({ text: text(choice?.text), votes: count(choice?.votes) })),
    };
  }
  result.thumbnail = mediaUrl(input.thumbnail);
  result.images = Array.isArray(input.images) ? input.images.slice(0, 10).map(mediaUrl).filter(Boolean) : [];
  return result;
}

export function normalizeTranscript(input) {
  return input?.ok === true && typeof input.text === 'string' && input.text.length <= 512 * 1024
    ? { ok: true, text: input.text, segments: count(input.segments) } : null;
}

export function normalizeCollection(collection = {}, stats) {
  const failed = Array.isArray(collection?.failedReplyParents)
    ? [...new Set(collection.failedReplyParents.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 160).slice(0, 35000))]
    : [];
  // Older exports could record a failed request only in their warning list.
  const skipped = failed.length > 0 || (Array.isArray(stats?.errors) && stats.errors.some((e) => /^Reply thread skipped:/i.test(e)));
  const pendingPages = count(collection?.pendingPages);
  const complete = collection?.status === 'complete' && !skipped && !pendingPages && !collection?.limitReached;
  return {
    status: complete ? 'complete' : 'partial',
    ...(failed.length ? { failedReplyParents: failed } : {}),
    reason: skipped && collection?.status === 'complete'
      ? 'Some replies could not be loaded. Refresh to retry.' : text(collection?.reason, 512),
    pendingPages,
    limitReached: collection?.limitReached === true,
  };
}

export function normalizeEntry(key, input, { maxLimitMB = DEFAULT_COMMENT_LIMIT_MB, skipSizeCheck = false } = {}) {
  const limitMB = normalizeCommentSizeLimitMB(maxLimitMB);
  const maxBytes = maxEntryBytesForLimitMB(limitMB);
  const maxComments = maxCommentsForLimitMB(limitMB);
  const limitLabel = Math.round(maxBytes / (1024 * 1024)) + ' MiB';
  if (!YTCT.isMediaSource(key) || !input || typeof input !== 'object') {
    throw new Error('This export exceeds the ' + limitLabel + ' limit or is invalid.');
  }
  if (!skipSizeCheck && !input.snapshot && size(input) > maxBytes) {
    throw new Error('This export exceeds the ' + limitLabel + ' limit or is invalid.');
  }
  const stem = sanitizeName(text(input.stem, 180), 180);
  const transcript = normalizeTranscript(input.transcript);
  if (!input.snapshot) {
    if (typeof input.markdown !== 'string' || markdownSourceKey(input.markdown) !== key) {
      throw new Error('Choose an export for the current YouTube video or post.');
    }
    const markdown = input.markdown.replace(/^(\uFEFF?# YouTube comments export\r?\n\r?\n- Source: )\S+/,
      (_, prefix) => prefix + sourceLink(key).href);
    return { stem, markdown, ...(transcript && { transcript }) };
  }
  const snapshot = input.snapshot;
  if (sourceKey(snapshot.source) !== key || !Array.isArray(snapshot.comments) || !snapshot.comments.length
    || snapshot.comments.length > maxComments || !snapshot.metadata || typeof snapshot.metadata !== 'object'
    || !snapshot.collection || !Array.isArray(snapshot.stats?.errors)) {
    throw new Error('Choose a valid export for the current YouTube video or post.');
  }
  const avatars = sanitizeAvatars(snapshot.avatars, maxComments) || Object.create(null);
  const seen = new Set();
  const comments = [];
  let compactCommentsBytes = 0;
  for (const rawComment of snapshot.comments) {
    const clean = normalizeComment(rawComment, avatars);
    if (!clean || seen.has(clean.id)) throw new Error('The export has invalid or duplicate comments.');
    seen.add(clean.id);
    comments.push(clean);
    if (!skipSizeCheck) {
      const packed = packComment(clean);
      if (packed) compactCommentsBytes += size(packed) + 1;
    }
  }
  const cleanAvatars = Object.keys(avatars).length ? { ...avatars } : null;
  const result = {
    stem,
    snapshot: {
      source: sourceLink(key).href,
      metadata: normalizeMetadata(snapshot.metadata, key),
      exportedAt: text(snapshot.exportedAt, 64),
      startedAt: text(snapshot.startedAt, 64) || null,
      reportedCount: count(snapshot.reportedCount),
      collection: normalizeCollection(snapshot.collection, snapshot.stats),
      stats: {
        requests: count(snapshot.stats.requests), attempts: count(snapshot.stats.attempts),
        sort: text(snapshot.stats.sort, 128), errors: snapshot.stats.errors.slice(0, 20).map((error) => text(error, 512)),
      },
      ...(cleanAvatars ? { avatars: cleanAvatars } : {}),
      ...(snapshot.hasAvatars === true ? { hasAvatars: true } : {}),
      comments,
    },
    ...(transcript && { transcript }),
  };
  if (!skipSizeCheck) {
    const envelopeBytes = size({ ...result, snapshot: { ...result.snapshot, comments: [] } });
    if (envelopeBytes + compactCommentsBytes > maxBytes) {
      throw new Error('This export exceeds the ' + limitLabel + ' limit.');
    }
  }
  return result;
}
