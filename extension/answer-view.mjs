import { timestampAnchor } from './comments-view.mjs';

const { TIMESTAMP_PATTERN, parseTimestampToSeconds, sourceKey } = YTCT;
let markdownInstance = null;
const getMarkdown = () => {
  if (!markdownInstance && globalThis.window?.markdownit) {
    markdownInstance = globalThis.window.markdownit({ html: false });
  }
  return markdownInstance;
};
// Matches single/multi/range bracketed comment refs ([C2], [C2, C5], [C1–C3]), parenthesized refs ((C2, C5)), or timestamps.
const BRACKET_REFS = String.raw`\[(?:comment\s+)?(C[1-9]\d*(?:\s*(?:,|;|\/|&|\band\b|[-–—])\s*(?:comment\s+)?C[1-9]\d*)*)\]`;
const PAREN_REFS = String.raw`\((C[1-9]\d*(?:\s*(?:,|;|\/|&|\band\b|[-–—])\s*C[1-9]\d*)*)\)`;
const linkPattern = new RegExp(BRACKET_REFS + '|' + PAREN_REFS + '|' + TIMESTAMP_PATTERN, 'giu');
const refTokenPattern = /\b(C[1-9]\d*)\b/gi;
const inlineRefsOnlyPattern = /^[\[(]?(?:comment\s+)?C[1-9]\d*(?:\s*(?:,|;|\/|&|\band\b|[-–—])\s*(?:comment\s+)?C[1-9]\d*)*[\])]?$/i;
const inlineTimestampOnlyPattern = /^\d{1,4}:(?:[0-5]\d:)?[0-5]\d(?:\s*(?:[-–—,/]|to)\s*\d{1,4}:(?:[0-5]\d:)?[0-5]\d)*$/i;
const safeTags = new Set('p h1 h2 h3 h4 h5 h6 ul ol li blockquote hr br table thead tbody tr th td em strong s code'.split(' '));

function commentRefLookup(rawRef, links) {
  const key = String(rawRef || '').toUpperCase();
  if (!key || !links?.comments?.has(key)) return null;
  return { ref: key, id: links.comments.get(key) };
}

export function extractCitedCommentIds(text, links) {
  if (!text || !links?.comments?.size) return [];
  const ids = [];
  const seen = new Set();
  const addRef = (rawRef) => {
    const hit = commentRefLookup(rawRef, links);
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      ids.push(hit.id);
    }
  };
  for (const match of String(text).matchAll(/\bC([1-9]\d*)(?:\s*[-–—]\s*C([1-9]\d*))?\b/gi)) {
    const start = Number(match[1]);
    addRef('C' + start);
    if (match[2]) {
      const end = Number(match[2]);
      if (end > start && end - start <= 12) {
        for (let n = start + 1; n <= end; n++) addRef('C' + n);
      } else {
        addRef('C' + end);
      }
    }
  }
  return ids;
}

export function extractCitedCommentPairs(text, links) {
  if (!text || !links?.comments?.size) return [];
  const pairs = [];
  const seen = new Set();
  const addRef = (rawRef) => {
    const hit = commentRefLookup(rawRef, links);
    if (hit && !seen.has(hit.ref)) {
      seen.add(hit.ref);
      pairs.push([hit.ref, hit.id]);
    }
  };
  for (const match of String(text).matchAll(/\bC([1-9]\d*)(?:\s*[-–—]\s*C([1-9]\d*))?\b/gi)) {
    const start = Number(match[1]);
    addRef('C' + start);
    if (match[2]) {
      const end = Number(match[2]);
      if (end > start && end - start <= 12) {
        for (let n = start + 1; n <= end; n++) addRef('C' + n);
      } else {
        addRef('C' + end);
      }
    }
  }
  return pairs;
}

function commentLink(id, jump) {
  const link = document.createElement('a');
  link.href = '#comment-' + encodeURIComponent(id);
  link.addEventListener('click', (event) => {
    event.preventDefault();
    jump(id);
  });
  return link;
}

function isYouTubeChannelLink(href) {
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase();
    return (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com')
      && /^\/(?:@|channel\/|c\/|user\/)/i.test(url.pathname);
  } catch {
    return false;
  }
}

function externalLink(href) {
  let url;
  try { url = new URL(href); } catch { return document.createElement('span'); }
  if (url.protocol !== 'https:' || url.username || url.password) return document.createElement('span');
  const link = document.createElement('a');
  link.href = url.href;
  link.title = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.referrerPolicy = 'no-referrer';
  return link;
}

function inRange(links, seconds) {
  return links.key.startsWith('video:') && seconds !== null && (!links.duration || seconds <= links.duration);
}

function appendRefList(node, openChar, inner, closeChar, links, actions) {
  const hits = [...inner.matchAll(refTokenPattern)].map((m) => ({
    index: m.index,
    raw: m[0],
    hit: commentRefLookup(m[1], links),
  }));
  const valid = hits.filter((h) => h.hit);
  if (!valid.length) return false;
  // Single clean [C#] keeps the classic "[C#]" anchor label.
  if (openChar === '[' && closeChar === ']' && hits.length === 1 && inner.trim().toUpperCase() === valid[0].hit.ref) {
    const link = commentLink(valid[0].hit.id, actions.jump);
    link.textContent = '[' + valid[0].hit.ref + ']';
    node.append(link);
    return true;
  }
  node.append(openChar);
  let pos = 0;
  for (const entry of hits) {
    if (!entry.hit) continue;
    if (entry.index > pos) node.append(inner.slice(pos, entry.index));
    const link = commentLink(entry.hit.id, actions.jump);
    link.textContent = entry.hit.ref;
    node.append(link);
    pos = entry.index + entry.raw.length;
  }
  if (pos < inner.length) node.append(inner.slice(pos));
  node.append(closeChar);
  return true;
}

function appendText(node, text, links, actions) {
  let end = 0;
  for (const match of text.matchAll(linkPattern)) {
    const label = match[0];
    const bracketInner = match[1];
    const parenInner = match[2];
    const ts = match[3];
    if (bracketInner || parenInner) {
      const inner = bracketInner || parenInner;
      const openChar = bracketInner ? '[' : '(';
      const closeChar = bracketInner ? ']' : ')';
      const fragment = document.createDocumentFragment();
      if (!appendRefList(fragment, openChar, inner, closeChar, links, actions)) continue;
      if (match.index > end) node.append(text.slice(end, match.index));
      node.append(fragment);
      end = match.index + label.length;
      continue;
    }
    if (ts) {
      const seconds = parseTimestampToSeconds(ts);
      if (!inRange(links, seconds)) continue;
      const link = timestampAnchor(links.key, seconds, actions.seek);
      if (match.index > end) node.append(text.slice(end, match.index));
      link.textContent = label;
      node.append(link);
      end = match.index + label.length;
    }
  }
  if (end < text.length) node.append(text.slice(end));
}

function collectLinkLabel(tokens, startIndex) {
  let depth = 0;
  let out = '';
  for (let i = startIndex; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.tag === 'a' && t.nesting === 1) depth++;
    else if (t.tag === 'a' && t.nesting === -1) {
      depth--;
      if (depth <= 0) break;
    } else if (t.type === 'text' || t.type === 'code_inline') {
      out += t.content || '';
    }
  }
  return out.trim();
}

function makeLink(href, label, links, actions) {
  const reference = /^\[?(?:comment\s+)?(C[1-9]\d*)\]?$/i.exec(label)?.[1];
  const refHit = reference ? commentRefLookup(reference, links) : null;
  if (refHit) return commentLink(refHit.id, actions.jump);
  if (links.key && sourceKey(href) === links.key) {
    const url = new URL(href);
    const id = url.searchParams.get('lc');
    if (id && [...links.comments.values()].includes(id)) return commentLink(id, actions.jump);
    const value = url.searchParams.get('t') || url.searchParams.get('start') || '';
    const time = /^\d+s?$/.test(value) ? parseInt(value, 10) : parseTimestampToSeconds(label);
    if (inRange(links, time)) return timestampAnchor(links.key, time, actions.seek);
  }
  // Never turn YouTube @username / channel links into highlighted hyperlinks.
  if (isYouTubeChannelLink(href)) return document.createElement('span');
  return externalLink(href);
}

function renderInlineCode(parent, content, links, actions, linkDepth) {
  const trimmed = String(content || '').trim();
  if (!linkDepth && trimmed) {
    if (inlineRefsOnlyPattern.test(trimmed)) {
      const inner = trimmed.replace(/^[\[(]/, '').replace(/[\])]$/, '');
      const fragment = document.createDocumentFragment();
      if (appendRefList(fragment, '[', inner, ']', links, actions)) {
        parent.append(fragment);
        return;
      }
    }
    if (inlineTimestampOnlyPattern.test(trimmed)) {
      const hasValidTimestamp = [...trimmed.matchAll(new RegExp(TIMESTAMP_PATTERN, 'gu'))]
        .some((m) => inRange(links, parseTimestampToSeconds(m[1])));
      if (hasValidTimestamp) {
        appendText(parent, trimmed, links, actions);
        return;
      }
    }
  }
  const child = document.createElement('code');
  child.textContent = content;
  parent.append(child);
}

function renderTokens(root, tokens, links, actions) {
  const stack = [root];
  let linkDepth = 0;
  for (const [index, token] of tokens.entries()) {
    const parent = stack.at(-1);
    if (token.type === 'inline') renderTokens(parent, token.children || [], links, actions);
    else if (token.nesting === -1) {
      if (token.tag === 'a') linkDepth = Math.max(0, linkDepth - 1);
      if (stack.length > 1) stack.pop();
    } else if (token.type === 'text') {
      if (linkDepth) parent.append(token.content);
      else {
        // Handle bold/italic wrapped refs like [**C2**] where brackets sit outside the strong/em token.
        const singleRef = /^(C[1-9]\d*)$/i.exec(token.content.trim());
        const prev = tokens[index - 2];
        const next = tokens[index + 2];
        if (singleRef && prev?.type === 'text' && prev.content.endsWith('[') && next?.type === 'text' && next.content.startsWith(']')) {
          const hit = commentRefLookup(singleRef[1], links);
          if (hit) {
            const link = commentLink(hit.id, actions.jump);
            link.textContent = hit.ref;
            parent.append(link);
            continue;
          }
        }
        appendText(parent, token.content, links, actions);
      }
    } else if (token.type === 'code_inline') {
      renderInlineCode(parent, token.content, links, actions, linkDepth);
    } else if (token.type === 'softbreak') parent.append(' ');
    else if (token.type === 'image') parent.append(token.content || '');
    else if (token.type === 'fence' || token.type === 'code_block') {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = token.content;
      pre.append(code);
      parent.append(pre);
    } else if (token.tag === 'a') {
      const label = collectLinkLabel(tokens, index);
      const link = makeLink(token.attrGet('href') || '', label, links, actions);
      parent.append(link);
      stack.push(link);
      linkDepth++;
    } else if (safeTags.has(token.tag) && !token.hidden) {
      const child = document.createElement(token.tag);
      const start = token.attrGet('start');
      if (token.tag === 'ol' && /^\d+$/.test(start || '')) child.start = Math.min(1000000, Number(start));
      if (token.content) child.textContent = token.content;
      parent.append(child);
      if (token.nesting === 1) stack.push(child);
    } else if (token.nesting === 1) stack.push(parent);
  }
}

export function renderAnswer(node, text, links, actions) {
  const fragment = document.createDocumentFragment();
  const markdown = getMarkdown();
  try {
    if (markdown) renderTokens(fragment, markdown.parse(text, {}), links, actions);
    else appendText(fragment, text, links, actions);
  } catch {
    // Keep a completed answer readable even if a particular Markdown token fails to render.
    node.textContent = text;
    return;
  }
  node.replaceChildren(fragment);
}
