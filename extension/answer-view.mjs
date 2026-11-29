import { timestampAnchor } from './comments-view.mjs';

const { TIMESTAMP_PATTERN, parseTimestampToSeconds, sourceKey } = YTCT;
let markdownInstance = null;
const getMarkdown = () => {
  if (!markdownInstance && globalThis.window?.markdownit) {
    markdownInstance = globalThis.window.markdownit({ html: false });
  }
  return markdownInstance;
};
const linkPattern = new RegExp(String.raw`\[(C[1-9]\d*)\]|` + TIMESTAMP_PATTERN, 'gu');
const inlineTimestampOnlyPattern = /^\d{1,4}:(?:[0-5]\d:)?[0-5]\d(?:\s*(?:[-–—,/]|to)\s*\d{1,4}:(?:[0-5]\d:)?[0-5]\d)*$/i;
const safeTags = new Set('p h1 h2 h3 h4 h5 h6 ul ol li blockquote hr br table thead tbody tr th td em strong s code'.split(' '));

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

function appendText(node, text, links, actions) {
  let end = 0;
  for (const match of text.matchAll(linkPattern)) {
    const label = match[0];
    let link;
    if (match[1] && links.comments.has(match[1])) link = commentLink(links.comments.get(match[1]), actions.jump);
    else if (match[2]) {
      const seconds = parseTimestampToSeconds(match[2]);
      if (inRange(links, seconds)) link = timestampAnchor(links.key, seconds, actions.seek);
    }
    if (!link) continue;
    node.append(text.slice(end, match.index));
    link.textContent = label;
    node.append(link);
    end = match.index + label.length;
  }
  node.append(text.slice(end));
}

function makeLink(href, label, links, actions) {
  const reference = /^\[?(C[1-9]\d*)\]?$/.exec(label)?.[1];
  if (reference && links.comments.has(reference)) return commentLink(links.comments.get(reference), actions.jump);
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
    const commentMatch = /^\[?(C[1-9]\d*)\]?$/.exec(trimmed);
    if (commentMatch && links.comments.has(commentMatch[1])) {
      const link = commentLink(links.comments.get(commentMatch[1]), actions.jump);
      link.textContent = '[' + commentMatch[1] + ']';
      parent.append(link);
      return;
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
      else appendText(parent, token.content, links, actions);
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
      const link = makeLink(token.attrGet('href') || '', tokens[index + 1]?.content || '', links, actions);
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
