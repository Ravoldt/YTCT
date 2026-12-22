import { relayPanelChat, relayResponse } from './loopback-stream.mjs';

const base = 'http://127.0.0.1:11434';
const keepAlive = '5m';

export function modelName(model) {
  const value = String(model || '').trim();
  if (!value) return '';
  return value.slice(value.lastIndexOf('/') + 1).includes(':') ? value : value + ':latest';
}

async function boundedText(response, maxBytes = 1024 * 1024) {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('Ollama response exceeded the size limit.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function boundedJson(response, maxBytes = 1024 * 1024) {
  return JSON.parse(await boundedText(response, maxBytes));
}

async function request(path, payload, signal, relay = relayPanelChat) {
  let response;
  try {
    response = payload
      ? await relayResponse((receive) => relay(path, payload, receive), signal)
      : await fetch(base + path, { signal, credentials: 'omit', redirect: 'error' });
  } catch (error) {
    signal?.throwIfAborted();
    if (payload) throw error;
    throw new Error('Could not reach Ollama on port 11434. Start Ollama and try again.', { cause: error });
  }
  if (!response.ok) {
    const text = await boundedText(response, 65536).catch(() => '');
    let reason = text;
    try { reason = JSON.parse(text).error || text; } catch {}
    if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(reason)) {
      reason = reason.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1000);
    } else {
      reason = String(reason || '').replace(/\r\n?/g, '\n').trim().slice(0, 8192);
    }
    throw new Error('Ollama HTTP ' + response.status + ' · ' + reason);
  }
  return response;
}

export async function loadedModel(model) {
  const target = modelName(model);
  if (!target) return null;
  const response = await request('/api/ps', null, AbortSignal.timeout(7000));
  const { models } = await boundedJson(response, 1024 * 1024);
  return models?.find((entry) => [entry.name, entry.model].some((name) =>
    typeof name === 'string' && modelName(name) === target)) || null;
}

export async function unloadModel(model, relay) {
  if (!model) return;
  const response = await request('/api/generate', { model, keep_alive: 0, stream: false }, AbortSignal.timeout(15000), relay);
  await boundedJson(response, 65536);
}

export function parseOllamaShow(data) {
  let contextLength = 0;
  if (data?.model_info && typeof data.model_info === 'object') {
    for (const [key, value] of Object.entries(data.model_info)) {
      if (key.endsWith('.context_length') && Number.isFinite(Number(value)) && Number(value) >= 1024) {
        contextLength = Math.max(contextLength, Math.floor(Number(value)));
      }
    }
  }
  if (!contextLength && typeof data?.parameters === 'string') {
    const match = /\bnum_ctx\s+(\d+)/i.exec(data.parameters);
    if (match && Number(match[1]) >= 1024) contextLength = Math.floor(Number(match[1]));
  }
  let thinking = null;
  if (Array.isArray(data?.capabilities)) {
    const supported = data.capabilities.includes('thinking');
    thinking = supported
      ? { supported: true, levels: ['default', 'off', 'on', 'low', 'medium', 'high'] }
      : { supported: false, levels: ['default'] };
  }
  return { contextLength, thinking };
}

export async function showModel(model, relay) {
  if (!model) return { contextLength: 0, thinking: null };
  const response = await request('/api/show', { model }, AbortSignal.timeout(10000), relay);
  const data = await boundedJson(response, 1024 * 1024);
  return parseOllamaShow(data);
}

export async function readChatStream(response, update, signal) {
  if (!response.body) throw new Error('Ollama returned an empty response.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let content = '';
  let thinkingText = '';
  let thinking = false;
  let metrics = null;
  function consume(line) {
    if (!line.trim()) return;
    const data = JSON.parse(line);
    if (data.error) throw new Error(data.error);
    if (typeof data.message?.thinking === 'string' && data.message.thinking) {
      thinking = true;
      if (thinkingText.length < 524288) thinkingText += data.message.thinking;
    } else if (data.message?.thinking) {
      thinking = true;
    }
    if (typeof data.message?.content === 'string') {
      content += data.message.content;
      if (content.length > 1048576) throw new Error('The local model answer exceeded the display limit.');
    }
    if (data.done === true) metrics = data;
  }
  try {
    while (!metrics) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      buffer += value || '';
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 512 * 1024) throw new Error('Ollama returned an oversized stream event.');
      const before = content.length;
      const beforeThink = thinkingText.length;
      const wasThinking = thinking;
      for (const line of lines) {
        consume(line);
        if (metrics) break;
      }
      if (done && !metrics) consume(buffer);
      if (content.length !== before || thinkingText.length !== beforeThink || thinking !== wasThinking) {
        update({ content, thinking, thinkingText });
      }
      if (done) break;
    }
    signal.throwIfAborted();
    if (!metrics) throw new Error('The Ollama stream ended early. Try the question again.');
    return { content, thinking, thinkingText, metrics };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function askOllama(session, history, question, settings, onChange, signal, {
  model = '', thinking = 'default', idleUnloadSeconds = 120, relay = relayPanelChat,
} = {}) {
  if (!model) throw new Error('Select an Ollama model in Settings → LLM.');
  let budgetScale = 1;
  let think = thinking === 'default' ? undefined
    : thinking === 'off' ? false
      : thinking === 'on' ? true : thinking;
  let triedThinkFallback = false;
  let retryWithoutThinking = false;
  const rawIdle = Number(idleUnloadSeconds);
  const idleSec = Number.isFinite(rawIdle)
    ? (rawIdle < 0 ? -1 : Math.min(86400, Math.floor(rawIdle)))
    : 120;
  const keepAliveOpt = idleSec === -1 ? { keep_alive: 0 } : (idleSec > 0 ? { keep_alive: idleSec } : {});
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)]);
  for (;;) {
    const context = YTCT.buildAiContext(session, history, question, settings, budgetScale);
    let visible = false;
    let result;
    const startedAt = performance.now();
    let firstTokenAt = 0;
    let firstContentAt = 0;
    try {
      const response = await request('/api/chat', {
        model,
        messages: context.messages,
        stream: true,
        ...keepAliveOpt,
        truncate: false,
        shift: false,
        ...(retryWithoutThinking ? { think: false } : think !== undefined ? { think } : {}),
        options: { num_ctx: session.contextWindow, num_predict: -1 },
      }, requestSignal, relay);
      result = await readChatStream(response, (update) => {
        if (!firstTokenAt && (update.content || update.thinking)) firstTokenAt = performance.now();
        if (!firstContentAt && update.content) firstContentAt = performance.now();
        if (update.content.trim()) visible = true;
        onChange({ ...update, links: context.links });
      }, requestSignal);
    } catch (error) {
      requestSignal.throwIfAborted();
      if (!visible && !retryWithoutThinking && think !== undefined && think !== false && !triedThinkFallback
        && /think|reasoning/i.test(error.message)) {
        triedThinkFallback = true;
        think = true;
        onChange({ status: 'Retrying with the model’s default thinking setting…' });
        continue;
      }
      if (visible || budgetScale !== 1 || !/context.{0,45}(limit|exceed|overflow|too long)|prompt.{0,45}(too long|exceed)|(?:user\s+)?input.{0,30}(too long|exceed|limit|length)|tokens?\s+exceeds?\s+(?:the\s+)?max|maximum context/i.test(error.message)) throw error;
      budgetScale = 0.65;
      onChange({ status: 'Retrying with less source text…' });
      continue;
    }
    const finishedAt = performance.now();
    const clientTimings = {
      promptSec: firstTokenAt > startedAt ? (firstTokenAt - startedAt) / 1000 : 0,
      generationSec: firstTokenAt > 0 && finishedAt > firstTokenAt ? (finishedAt - firstTokenAt) / 1000 : 0,
      contentSec: firstContentAt > 0 && finishedAt > firstContentAt ? (finishedAt - firstContentAt) / 1000 : 0,
      totalSec: finishedAt > startedAt ? (finishedAt - startedAt) / 1000 : 0,
    };
    if (result.content.trim()) {
      return {
        ...result,
        clientTimings,
        usage: {
          prompt_tokens: Number(result.metrics?.prompt_eval_count) || 0,
          completion_tokens: Number(result.metrics?.eval_count) || 0,
        },
        context,
      };
    }
    if (retryWithoutThinking || (!result.thinking && result.metrics?.done_reason !== 'length')) {
      throw new Error('Ollama finished without answer text. Try a shorter question or a larger context window.');
    }
    retryWithoutThinking = true;
    onChange({ status: 'Thinking used the response budget. Retrying with thinking off…' });
  }
}
