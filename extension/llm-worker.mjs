// Connection flow and provider metadata adapted from Cline (Apache-2.0).
// See licenses/LICENSE-CLINE.txt and THIRD_PARTY_NOTICES.md for attribution and changes.
import {
  activeProfile, canonicalEndpoint, chatEndpoint, effectiveContextWindow, knownModelCapabilities,
  maskKey, modelsEndpoint, normalizeLlmConfig, normalizeProfile, normalizeSystemPrompt, originPattern,
  profileDestination, providerHeaders, providerKeyRequired, providerOrigin, providerSpecFor,
  reasoningEffort, resolveModelCapabilities,
} from './llm-config.mjs';
import { mergeOpenRouterPricing } from './pricing.mjs';
import { relayOffscreen } from './offscreen-worker.mjs';
import { relayLoopback } from './loopback-worker.mjs';
import { showModel } from './ollama.mjs';

const CONFIG_KEY = 'llmConfig';
const KEYS_KEY = 'llmKeys';
let pendingWrite = Promise.resolve();

function configWrite(action) {
  const task = pendingWrite.then(action);
  pendingWrite = task.catch(() => {});
  return task;
}

function cleanKey(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validateKey(value) {
  const key = cleanKey(value);
  if (/[\x00-\x1f\x7f]/.test(key)) throw new Error('API keys cannot contain line breaks or control characters.');
  return key;
}

function credentialScope(profile) {
  try { return JSON.stringify([profile.provider, canonicalEndpoint(profile.endpoint)]); }
  catch { return ''; }
}

function keyFor(keys, profile) {
  const record = keys[profile.id];
  return record?.scope && record.scope === credentialScope(profile) ? record.value : '';
}

async function readState() {
  const stored = await chrome.storage.local.get([CONFIG_KEY, KEYS_KEY]);
  const config = normalizeLlmConfig(stored[CONFIG_KEY]);
  const oldKeys = stored[KEYS_KEY] || {};
  const keys = Object.create(null);
  for (const profile of config.profiles) {
    if (!Object.hasOwn(oldKeys, profile.id)) continue;
    const record = oldKeys[profile.id];
    const scope = credentialScope(profile);
    if (!scope) continue;
    if (record?.scope === scope && cleanKey(record.value)) keys[profile.id] = record;
    // Old keys had no destination binding. Preserve only keys on the built-in endpoint.
    else if (cleanKey(record) && scope === credentialScope({ ...profile, endpoint: providerSpecFor(profile).defaultEndpoint })) {
      keys[profile.id] = { scope, value: cleanKey(record) };
    }
  }
  return { config, keys, needsMigration: !stored[CONFIG_KEY] || JSON.stringify(oldKeys) !== JSON.stringify(keys) };
}

function sanitize(config, keys) {
  return {
    ...config,
    profiles: config.profiles.map((profile) => ({
      ...profile,
      hasKey: !!keyFor(keys, profile),
      keyHint: keyFor(keys, profile).slice(-4),
    })),
  };
}

async function persist(config, keys) {
  const view = sanitize(config, keys);
  await chrome.storage.local.set({ [CONFIG_KEY]: view, [KEYS_KEY]: keys });
  return view;
}

export function getLlmConfig() {
  return configWrite(async () => {
    const { config, keys, needsMigration } = await readState();
    return needsMigration ? persist(config, keys) : sanitize(config, keys);
  });
}

export function saveLlmProfile(message = {}) {
  return configWrite(() => saveProfile(message));
}

async function saveProfile(message) {
  const { config, keys } = await readState();
  const draft = message.profile && typeof message.profile === 'object' ? message.profile : {};
  const profile = normalizeProfile(draft, config.profiles.length);
  if (profile.provider === 'ollama') profile.endpoint = 'http://127.0.0.1:11434';
  profile.endpoint = canonicalEndpoint(profile.endpoint);
  if (!profile.model) throw new Error('Enter a model name.');
  if (config.profiles.some((row) => row.id === profile.id && row.id !== draft.id)) profile.id = crypto.randomUUID();
  const key = validateKey(message.key);
  if (message.clearKey || !keyFor(keys, profile)) delete keys[profile.id];
  if (key) keys[profile.id] = { scope: credentialScope(profile), value: key };
  profile.lastUsedAt = Date.now();
  const index = config.profiles.findIndex((row) => row.id === profile.id);
  if (index >= 0) config.profiles[index] = profile;
  else config.profiles.push(profile);
  if (config.profiles.length > 50) delete keys[config.profiles.shift().id];
  config.activeProfileId = profile.id;
  if (message.assistantName !== undefined) {
    profile.name = String(message.assistantName || '').trim().slice(0, 32);
  }
  if (message.systemPrompt !== undefined) {
    config.systemPrompt = normalizeSystemPrompt(message.systemPrompt);
  }
  const saved = await persist(config, keys);
  return { config: saved, profileId: profile.id };
}

export function saveLlmSystemPrompt(systemPrompt = '') {
  return configWrite(async () => {
    const { config, keys } = await readState();
    config.systemPrompt = normalizeSystemPrompt(systemPrompt);
    return { config: await persist(config, keys) };
  });
}

export function activateLlmProfile(id) {
  return configWrite(() => activateProfile(id));
}

async function activateProfile(id) {
  const { config, keys } = await readState();
  const profile = config.profiles.find((row) => row.id === id);
  if (!profile) throw new Error('That saved LLM profile no longer exists.');
  config.activeProfileId = profile.id;
  profile.lastUsedAt = Date.now();
  return { config: await persist(config, keys), profileId: profile.id };
}

export function deleteLlmProfile(id) {
  return configWrite(() => deleteProfile(id));
}

async function deleteProfile(id) {
  const { config, keys } = await readState();
  const before = config.profiles.length;
  config.profiles = config.profiles.filter((row) => row.id !== id);
  delete keys[id];
  if (config.profiles.length === before) throw new Error('That saved LLM profile no longer exists.');
  if (config.activeProfileId === id || !config.profiles.some((row) => row.id === config.activeProfileId)) {
    config.activeProfileId = config.profiles[0]?.id || '';
  }
  return { config: await persist(config, keys), profileId: config.activeProfileId };
}

export async function revealLlmKey(id) {
  const { config, keys } = await readState();
  const profile = config.profiles.find((row) => row.id === id);
  const key = profile ? keyFor(keys, profile) : '';
  if (!key) throw new Error('No API key is saved for this profile.');
  return { key, hint: maskKey(key.slice(-4)) };
}

export async function activeOllamaModel(profileId, destination) {
  const { config } = await readState();
  const profile = config.profiles.find((row) => row.id === profileId);
  if (profile?.provider !== 'ollama' || profileDestination(profile) !== destination) {
    throw new Error('The Ollama profile changed. Review the destination and try again.');
  }
  return profile.model;
}

export async function activeLocalProfile(profileId, destination) {
  const { config } = await readState();
  const profile = config.profiles.find((row) => row.id === profileId);
  if (!profile || !providerSpecFor(profile).local || profileDestination(profile) !== destination) {
    throw new Error('The local LLM profile changed. Review the destination and try again.');
  }
  return profile;
}

export function llamaCppUnloadEndpoint(endpoint) {
  const base = canonicalEndpoint(endpoint);
  const root = base.replace(/\/v1(?:\/chat\/completions)?$/i, '').replace(/\/chat\/completions$/i, '');
  return root + '/models/unload';
}

export async function unloadLocalServerModel({ provider, endpoint, model, profileId = '', key: explicitKey = '' } = {}) {
  if (!model || !endpoint) return { ok: false, skipped: true };
  if (provider !== 'llamacpp' && provider !== 'lmstudio' && provider !== 'openwebui') {
    return { ok: false, unsupported: true };
  }
  const base = canonicalEndpoint(endpoint);
  const profile = normalizeProfile({ id: profileId, provider, endpoint: base, model });
  try {
    await ensureHostAccess(profile);
  } catch {
    return { ok: false, denied: true };
  }
  const { config, keys } = await readState();
  const saved = profileId ? config.profiles.find((row) => row.id === profileId) : null;
  const key = cleanKey(explicitKey) || (saved && credentialScope(saved) === credentialScope(profile) ? keyFor(keys, saved) : '');
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...providerHeaders(profile, key, 'models'),
  };
  const postUnload = (url, payload) => fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
    credentials: 'omit',
    redirect: 'error',
  });
  const tryOpenWebUiUnload = async (url) => {
    const payloads = [{ model }, { model_id: model }, { id: model }];
    let lastStatus = 0;
    for (const payload of payloads) {
      const res = await postUnload(url, payload);
      lastStatus = res.status;
      if (res.ok) return { ok: true };
      if (res.status !== 422) break;
    }
    return { ok: false, status: lastStatus };
  };
  try {
    const origin = new URL(base).origin;
    if (provider === 'openwebui') {
      const primary = await tryOpenWebUiUnload(origin + '/api/models/unload');
      if (primary.ok) return { ok: true };
      let lastStatus = primary.status || 0;
      if ([404, 405, 501].includes(lastStatus)) {
        for (const fallbackUrl of [origin + '/openai/models/unload', origin + '/models/unload']) {
          const res = await postUnload(fallbackUrl, { model });
          lastStatus = res.status;
          if (res.ok) return { ok: true };
          if (![404, 405, 501].includes(res.status)) break;
        }
      }
      if ([404, 405, 501].includes(lastStatus)) return { ok: false, unsupported: true };
      return { ok: false, status: lastStatus };
    }
    if (provider === 'llamacpp') {
      const candidates = [...new Set([
        llamaCppUnloadEndpoint(base),
        base.replace(/\/chat\/completions$/i, '') + '/models/unload',
        origin + '/api/models/unload',
      ])];
      let lastStatus = 0;
      for (const url of candidates) {
        if (url.endsWith('/api/models/unload')) {
          const ow = await tryOpenWebUiUnload(url);
          if (ow.ok) return { ok: true };
          lastStatus = ow.status || 0;
        } else {
          const res = await postUnload(url, { model });
          lastStatus = res.status;
          if (res.ok) return { ok: true };
        }
        if (![404, 405, 501].includes(lastStatus)) break;
      }
      if ([404, 405, 501].includes(lastStatus)) return { ok: false, unsupported: true };
      return { ok: false, status: lastStatus };
    }
    // LM Studio native REST v1 unload: look up loaded instance_id first, fall back to model ID.
    let instanceIds = [];
    try {
      const listRes = await fetch(origin + '/api/v1/models', {
        headers: { Accept: 'application/json', ...providerHeaders(profile, key, 'models') },
        signal: AbortSignal.timeout(5000),
        credentials: 'omit',
        redirect: 'error',
      });
      if (listRes.ok) {
        const data = await boundedResponse(listRes, 512 * 1024).json();
        const rows = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
        for (const row of rows) {
          const matchesModel = row?.key === model || row?.id === model || row?.model === model;
          if (!matchesModel) continue;
          if (Array.isArray(row?.loaded_instances)) {
            for (const inst of row.loaded_instances) {
              if (typeof inst?.id === 'string' && inst.id) instanceIds.push(inst.id);
            }
          }
        }
      }
    } catch {}
    if (!instanceIds.length) instanceIds = [model];
    let unloaded = false;
    for (const instanceId of instanceIds) {
      const res = await postUnload(origin + '/api/v1/models/unload', { instance_id: instanceId });
      if (res.ok) unloaded = true;
    }
    return { ok: unloaded };
  } catch {
    return { ok: false };
  }
}

async function chatProfile(profileId, destination) {
  const { config, keys } = await readState();
  const profile = profileId
    ? config.profiles.find((row) => row.id === profileId)
    : activeProfile(config);
  if (!profile) throw new Error('Configure an LLM profile in Settings → LLM.');
  if (profileDestination(profile) !== destination) {
    throw new Error('The LLM profile changed. Review the destination and try again.');
  }
  return { profile, key: keyFor(keys, profile) };
}

function friendlyFetchError(error, endpoint, profile, key = '') {
  if (error?.name === 'AbortError') return error;
  let origin = endpoint;
  try { origin = new URL(endpoint).origin; } catch {}
  const label = profile?.label || 'the provider';
  if (error?.name === 'TimeoutError' || /timed out/i.test(error?.message || '')) {
    return new Error('The request to ' + origin + ' timed out. Check the endpoint and try again.');
  }
  if (error instanceof TypeError) {
    return new Error('Could not reach ' + origin + '. Check the base URL and grant host access for custom domains.');
  }
  return new Error(label + ': ' + scrubKey(error?.message || String(error), key));
}

async function ensureHostAccess(profile) {
  const pattern = originPattern(profile);
  if (!pattern) throw new Error('Enter a valid http(s) base URL.');
  let granted = false;
  try { granted = await chrome.permissions.contains({ origins: [pattern] }); } catch {}
  if (granted) return;
  const error = new Error('Host access is missing for ' + providerOrigin(profile)
    + '. Open “Grant network access” in Settings → LLM, then try again.');
  error.code = 'HOST_ACCESS';
  throw error;
}

function extractText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => {
    if (typeof part === 'string') return part;
    if (typeof part?.text === 'string') return part.text;
    if (typeof part?.content === 'string') return part.content;
    return '';
  }).join('');
  if (typeof value?.text === 'string') return value.text;
  return '';
}

function usageFor(value) {
  if (!value || typeof value !== 'object') return null;
  const prompt = Number(value.prompt_tokens ?? value.input_tokens);
  const completion = Number(value.completion_tokens ?? value.output_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(Number(value.total_tokens))
      ? Number(value.total_tokens)
      : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
  };
}

function scrubKey(text, key) {
  let out = String(text);
  if (!key) return out;
  out = out.split(key).join('[API key]');
  const encoded = encodeURIComponent(key);
  if (encoded !== key) out = out.split(encoded).join('[API key]');
  return out;
}

// Never mutate error.message directly — DOMException (e.g. AbortSignal.timeout) exposes a getter-only .message.
function scrubError(error, key) {
  const rawMessage = error?.name === 'TimeoutError'
    ? 'Timed out waiting for the model to respond.'
    : (error?.message || String(error || 'Request failed.'));
  const wrapped = new Error(scrubKey(rawMessage, key));
  if (error && typeof error === 'object') {
    if (error.status !== undefined) wrapped.status = error.status;
    if (error.code !== undefined) wrapped.code = error.code;
    if (error.endpoint !== undefined) wrapped.endpoint = error.endpoint;
  }
  return wrapped;
}

const MAX_PROVIDER_ERROR_CHARS = 8192;

function formatProviderErrorDetail(raw, key) {
  let detail = raw;
  try {
    const data = JSON.parse(raw);
    const candidate = data?.error?.message ?? (typeof data?.error === 'string' ? data.error : null)
      ?? data?.message ?? (data?.error && typeof data.error === 'object' ? JSON.stringify(data.error) : null);
    if (candidate !== null && candidate !== undefined) detail = candidate;
  } catch {}
  let text = scrubKey(typeof detail === 'string' ? detail : String(detail ?? ''), key);
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(text)) {
    text = text
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1000);
    return text;
  }
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_PROVIDER_ERROR_CHARS);
}

export function providerError(status, raw, profile, endpoint, key) {
  const detail = formatProviderErrorDetail(raw, key);
  const label = profile?.label || providerSpecFor(profile).label || 'The provider';
  let message;
  if (status === 401) message = 'API key rejected by ' + label + ' (401). Check the key and try again.';
  else if (status === 403) message = label + ' denied access (403). Check the key permissions and model access.';
  else if (status === 404) message = label + ' returned 404. Check the base URL, API path, and model.';
  else if (status === 429) message = label + ' is rate-limiting requests (429). Wait and try again.';
  else if (status >= 500) message = label + ' had a server error (' + status + '). Try again shortly.';
  else message = label + ' returned HTTP ' + status + '.';
  if (detail && !message.toLocaleLowerCase().includes(detail.toLocaleLowerCase())) message += ' ' + detail;
  const error = new Error(message);
  error.status = status;
  error.endpoint = endpoint;
  return error;
}

function boundedResponse(response, maxBytes = 4 * 1024 * 1024) {
  if (!response.body) throw new Error('The provider returned an empty response.');
  let bytes = 0;
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error('The provider response exceeded the size limit.');
      controller.enqueue(chunk);
    },
  })), { headers: response.headers });
}

function extractContextLength(row) {
  if (!row || typeof row !== 'object') return 0;
  const candidates = [
    row.context_length,
    row.context_window,
    row.max_context_length,
    row.max_input_tokens,
    row.input_token_limit,
    row.inputTokenLimit,
    row.top_provider?.context_length,
    row.meta?.n_ctx_train,
    row.loaded_context_length,
    row.info?.params?.num_ctx,
  ];
  for (const raw of candidates) {
    const value = Math.floor(Number(raw));
    if (Number.isFinite(value) && value >= 1024) return value;
  }
  return 0;
}

function extractMaxOutputTokens(row) {
  if (!row || typeof row !== 'object') return 0;
  const candidates = [
    row.max_output_tokens,
    row.max_completion_tokens,
    row.output_token_limit,
    row.outputTokenLimit,
    row.top_provider?.max_completion_tokens,
  ];
  for (const raw of candidates) {
    const value = Math.floor(Number(raw));
    if (Number.isFinite(value) && value >= 256) return value;
  }
  return 0;
}

function extractThinkingMeta(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.capabilities && typeof row.capabilities === 'object' && !Array.isArray(row.capabilities)) {
    const capThinking = row.capabilities.thinking;
    if (typeof capThinking === 'boolean' || typeof capThinking?.supported === 'boolean') {
      const supported = typeof capThinking === 'boolean' ? capThinking : capThinking.supported;
      if (!supported) return { supported: false, levels: ['default'] };
      const effort = row.capabilities.effort;
      const levels = ['default', 'off'];
      if (effort?.supported && typeof effort === 'object') {
        for (const level of ['low', 'medium', 'high']) {
          if (effort[level]?.supported !== false) levels.push(level);
        }
      } else {
        levels.push('low', 'medium', 'high');
      }
      return { supported: true, levels };
    }
  }
  if (Array.isArray(row.capabilities)) {
    const supported = row.capabilities.includes('thinking') || row.capabilities.includes('reasoning');
    return supported
      ? { supported: true, levels: ['default', 'off', 'on', 'low', 'medium', 'high'] }
      : { supported: false, levels: ['default'] };
  }
  if (Array.isArray(row.supported_parameters)) {
    const params = new Set(row.supported_parameters.map((item) => String(item).toLowerCase()));
    if (params.has('reasoning') || params.has('include_reasoning') || params.has('reasoning_effort')) {
      return { supported: true, levels: ['default', 'off', 'low', 'medium', 'high'] };
    }
    return { supported: false, levels: ['default'] };
  }
  if (Array.isArray(row.reasoning_effort_levels) && row.reasoning_effort_levels.length) {
    return { supported: true, levels: ['default', ...row.reasoning_effort_levels] };
  }
  for (const flag of [row.thinking, row.supports_thinking, row.supports_reasoning, row.reasoning]) {
    if (typeof flag === 'boolean') {
      return flag
        ? { supported: true, levels: ['default', 'off', 'low', 'medium', 'high'] }
        : { supported: false, levels: ['default'] };
    }
  }
  return null;
}

export function parseModelCatalog(provider, data) {
  const rows = Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.models) ? data.models
      : Array.isArray(data) ? data : [];
  const byId = new Map();
  for (const row of rows) {
    const id = typeof row === 'string' ? row.trim() : String(row?.id || row?.name || row?.model || '').trim();
    if (!id) continue;
    const apiMeta = typeof row === 'object' && row
      ? {
        contextLength: extractContextLength(row),
        maxOutputTokens: extractMaxOutputTokens(row),
        thinking: extractThinkingMeta(row),
      }
      : null;
    if (!byId.has(id)) byId.set(id, resolveModelCapabilities(provider, id, apiMeta));
  }
  const models = [...byId.keys()].sort((a, b) => a.localeCompare(b)).slice(0, 500);
  const modelMeta = {};
  for (const id of models) modelMeta[id] = byId.get(id);
  return { models, modelMeta };
}

function approxPromptTokens(messages) {
  let chars = 0;
  for (const m of messages || []) chars += String(m?.content || '').length + 24;
  return Math.ceil(chars / 3.5);
}

function isNativeGeminiEndpoint(profile) {
  if (profile?.provider !== 'gemini') return false;
  try {
    return new URL(canonicalEndpoint(profile.endpoint)).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function geminiThinkingConfig(modelId, level) {
  if (!level || level === 'default') return null;
  const leaf = String(modelId || '').toLowerCase().replace(/^models\//, '');
  if (/^gemini-2\.5/.test(leaf)) {
    const budget = level === 'off' ? 0 : level === 'low' ? 1024 : level === 'high' ? 24576 : 8192;
    return { thinkingBudget: budget };
  }
  const mapped = level === 'off' ? 'MINIMAL'
    : level === 'low' ? 'LOW'
      : level === 'high' ? 'HIGH'
        : 'MEDIUM';
  return { thinkingLevel: mapped };
}

async function requestNativeGeminiChat(profile, key, messages, thinking, signal, options = {}) {
  const modelId = String(profile.model || '').trim().replace(/^models\//i, '');
  if (!modelId) throw new Error('Enter or select a model first.');
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(modelId) + ':streamGenerateContent?alt=sse';
  const systemParts = [];
  const contents = [];
  for (const msg of messages || []) {
    const text = String(msg?.content || '');
    if (!text) continue;
    if (msg.role === 'system') {
      systemParts.push({ text });
      continue;
    }
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push({ text });
    else contents.push({ role, parts: [{ text }] });
  }
  const body = { contents };
  if (systemParts.length) body.systemInstruction = { parts: systemParts };
  if (options.allowWebSearch) body.tools = [{ google_search: {} }];

  const generationConfig = {};
  const maxOut = Math.floor(Number(
    options.maxOutputTokens || profile.maxOutputTokens
    || knownModelCapabilities(profile.provider, profile.model).maxOutputTokens || 0,
  )) || 0;
  const ctxLimit = Math.floor(Number(options.contextWindow || effectiveContextWindow(profile))) || 0;
  if (maxOut > 0) {
    const headroom = ctxLimit > 0 ? Math.max(2048, ctxLimit - approxPromptTokens(messages) - 512) : maxOut;
    generationConfig.maxOutputTokens = Math.min(maxOut, headroom);
  }
  const level = profile.thinkingCapabilities?.supported === false ? 'default' : (thinking || profile.thinking || 'default');
  const thinkingConfig = geminiThinkingConfig(modelId, level);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;

  const headers = {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    'x-goog-api-key': key,
  };
  const send = async () => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal, credentials: 'omit', redirect: 'error',
      });
      if (response.ok) return { response };
      return { status: response.status, raw: await boundedResponse(response, 65536).text() };
    } catch (error) {
      signal.throwIfAborted();
      throw friendlyFetchError(error, endpoint, profile, key);
    }
  };
  let result = await send();
  if (result.status === 400 && body.generationConfig?.thinkingConfig && /thinking/i.test(result.raw)) {
    delete body.generationConfig.thinkingConfig;
    if (!Object.keys(body.generationConfig).length) delete body.generationConfig;
    result = await send();
  }
  if (result.status === 400 && body.generationConfig?.maxOutputTokens && /maxoutputtokens|max_output_tokens|exceed|range/i.test(result.raw)) {
    delete body.generationConfig.maxOutputTokens;
    if (!Object.keys(body.generationConfig).length) delete body.generationConfig;
    result = await send();
  }
  if (result.response) return result.response;
  throw providerError(result.status, result.raw, profile, endpoint, key);
}

function isMetaResponsesEndpoint(profile) {
  if (profile?.provider !== 'meta') return false;
  try {
    const base = canonicalEndpoint(profile.endpoint || providerSpecFor(profile).defaultEndpoint);
    const host = new URL(base).hostname.toLowerCase();
    return host === 'api.meta.ai' || host.endsWith('.meta.ai');
  } catch {
    return false;
  }
}

async function requestMetaResponsesChat(profile, key, messages, thinking, signal, options = {}) {
  const base = canonicalEndpoint(profile.endpoint || providerSpecFor(profile).defaultEndpoint);
  const endpoint = /\/responses$/i.test(base)
    ? base
    : base.replace(/\/chat\/completions$/i, '') + '/responses';
  const systemParts = [];
  const input = [];
  for (const msg of messages || []) {
    const content = String(msg?.content || '');
    if (!content) continue;
    if (msg.role === 'system') {
      systemParts.push(content);
      continue;
    }
    input.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content });
  }
  const body = {
    model: profile.model,
    input,
    stream: true,
  };
  if (systemParts.length) body.instructions = systemParts.join('\n\n');
  if (options.allowWebSearch) body.tools = [{ type: 'web_search' }];

  const maxOut = Math.floor(Number(
    options.maxOutputTokens || profile.maxOutputTokens
    || knownModelCapabilities(profile.provider, profile.model).maxOutputTokens || 0,
  )) || 0;
  const ctxLimit = Math.floor(Number(options.contextWindow || effectiveContextWindow(profile))) || 0;
  if (maxOut > 0) {
    const headroom = ctxLimit > 0 ? Math.max(2048, ctxLimit - approxPromptTokens(messages) - 512) : maxOut;
    body.max_output_tokens = Math.min(maxOut, headroom);
  }
  const effort = profile.thinkingCapabilities?.supported === false ? '' : reasoningEffort(thinking || profile.thinking);
  if (effort && effort !== 'none') body.reasoning = { effort };

  const headers = {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    ...providerHeaders(profile, key, 'chat'),
  };
  const send = async () => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal, credentials: 'omit', redirect: 'error',
      });
      if (response.ok) return { response };
      return { status: response.status, raw: await boundedResponse(response, 65536).text() };
    } catch (error) {
      signal.throwIfAborted();
      throw friendlyFetchError(error, endpoint, profile, key);
    }
  };
  let result = await send();
  if (result.status === 400 && body.reasoning && /reasoning|effort/i.test(result.raw)) {
    delete body.reasoning;
    result = await send();
  }
  if (result.status === 400 && body.tools && /web_search|tool|unsupported|not supported/i.test(result.raw)) {
    delete body.tools;
    result = await send();
  }
  if (result.status === 400 && body.max_output_tokens && /max_output_tokens|exceed|range/i.test(result.raw)) {
    delete body.max_output_tokens;
    result = await send();
  }
  if (result.response) return result.response;
  throw providerError(result.status, result.raw, profile, endpoint, key);
}

function isDeepSeekTarget(profile) {
  if (profile?.provider === 'deepseek') return true;
  try {
    const host = new URL(canonicalEndpoint(profile?.endpoint || '')).hostname.toLowerCase();
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  } catch {
    return false;
  }
}

function isInputTooLongError(raw) {
  return /(?:user\s+)?input.{0,30}too long|tokens?\s+exceeds?\s+(?:the\s+)?max/i.test(String(raw || ''));
}

async function requestChat(profile, key, messages, thinking, signal, options = {}) {
  if (providerKeyRequired(profile) && !key) {
    throw new Error('Add an API key for ' + profile.label + ' in Settings → LLM.');
  }
  const allowWebSearch = typeof options.allowWebSearch === 'boolean' ? options.allowWebSearch : !!profile.allowWebSearch;
  // Gemini's OpenAI-compatible endpoint rejects native `google_search` grounding tools;
  // route Google Search-enabled Gemini requests through Gemini's native streaming endpoint on the same origin.
  if (allowWebSearch && isNativeGeminiEndpoint(profile)) {
    return requestNativeGeminiChat(profile, key, messages, thinking, signal, { ...options, allowWebSearch });
  }
  // Meta's Model API exposes native `web_search` exclusively on /v1/responses.
  if (allowWebSearch && isMetaResponsesEndpoint(profile)) {
    return requestMetaResponsesChat(profile, key, messages, thinking, signal, { ...options, allowWebSearch });
  }
  const endpoint = chatEndpoint(profile);
  if (!endpoint) throw new Error('Enter a valid base URL in Settings → LLM.');
  const spec = providerSpecFor(profile);
  const body = { model: profile.model, messages, stream: true };

  // Never artificially cap output at 4096: use the model's true max output tokens
  // (clamped to remaining context headroom), or omit to let the provider use its full max.
  const maxOut = Math.floor(Number(
    options.maxOutputTokens || profile.maxOutputTokens
    || knownModelCapabilities(profile.provider, profile.model).maxOutputTokens || 0,
  )) || 0;
  const ctxLimit = Math.floor(Number(options.contextWindow || effectiveContextWindow(profile))) || 0;
  if (maxOut > 0) {
    const headroom = ctxLimit > 0 ? Math.max(2048, ctxLimit - approxPromptTokens(messages) - 512) : maxOut;
    body.max_tokens = Math.min(maxOut, headroom);
  } else if (profile.provider === 'anthropic') {
    body.max_tokens = 8192;
  }

  if (!spec.local) body.stream_options = { include_usage: true };
  if (profile.provider === 'lmstudio') {
    const idleSec = Number(profile.idleUnloadSeconds);
    if (idleSec === -1) body.ttl = 1;
    else if (idleSec > 0) body.ttl = Math.floor(idleSec);
  }
  const effort = profile.thinkingCapabilities?.supported === false ? '' : reasoningEffort(thinking || profile.thinking);
  if (effort && !(profile.provider === 'meta' && effort === 'none')) body.reasoning_effort = effort;

  // Per-provider web search / built-in tool permission controls.
  if (profile.provider === 'perplexity') {
    if (!allowWebSearch) body.disable_search = true;
  } else if (profile.provider === 'openrouter') {
    if (allowWebSearch) body.plugins = [{ id: 'web' }];
  } else if (profile.provider === 'xai') {
    body.search_parameters = { mode: allowWebSearch ? 'auto' : 'off' };
  } else if (profile.provider === 'gemini') {
    if (allowWebSearch) body.tools = [{ google_search: {} }];
  } else if (profile.provider === 'openai') {
    if (allowWebSearch && /search/i.test(profile.model)) body.web_search_options = {};
  } else if (profile.provider === 'deepseek') {
    if (allowWebSearch) {
      body.tools = /deepseek-v4-pro/i.test(profile.model)
        ? [{ type: 'web_search' }]
        : [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }];
    }
  } else if (profile.provider === 'zai') {
    if (allowWebSearch) body.tools = [{ type: 'web_search', web_search: { enable: true } }];
  }

  const headers = {
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
    ...providerHeaders(profile, key, 'chat'),
  };
  const send = async () => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal, credentials: 'omit', redirect: 'error',
      });
      if (response.ok) return { response };
      return { status: response.status, raw: await boundedResponse(response, 65536).text() };
    } catch (error) {
      signal.throwIfAborted();
      throw friendlyFetchError(error, endpoint, profile, key);
    }
  };
  let result = await send();
  if (result.status === 400 && body.stream_options && /stream_options|include_usage/i.test(result.raw)) {
    delete body.stream_options;
    result = await send();
  }
  if (result.status === 400 && body.ttl !== undefined && /ttl|unknown field|unrecognized/i.test(result.raw)) {
    delete body.ttl;
    result = await send();
  }
  if (result.status === 400 && body.reasoning_effort && /reasoning_effort/i.test(result.raw)) {
    delete body.reasoning_effort;
    result = await send();
  }
  if (result.status === 400 && isDeepSeekTarget(profile) && Array.isArray(body.tools) && body.tools.length
    && isInputTooLongError(result.raw)) {
    // DeepSeek's server-side web-tools / URL-reader pipeline enforces a 32k user-input cap
    // even on 1M-context models; try dropping URL reading first, then drop web tools to keep full context.
    if (body.tools.length > 1 && body.tools.some((t) => t?.type === 'deepseek_read_url')) {
      body.tools = body.tools.filter((t) => t?.type !== 'deepseek_read_url');
      result = await send();
    }
    if (result.status === 400 && Array.isArray(body.tools) && body.tools.length && isInputTooLongError(result.raw)) {
      delete body.tools;
      result = await send();
      if (result.response && options.requestMeta) {
        options.requestMeta.webSearchDisabled = true;
        options.requestMeta.fallbackNote = 'DeepSeek’s web tools limit input to 32k tokens; sent without web search to keep full context.';
      }
    }
  }
  if (result.status === 400 && profile.provider === 'deepseek' && Array.isArray(body.tools) && body.tools.length === 2
    && /tool|deepseek_read_url|deepseek_web_search|invalid|unsupported|not supported/i.test(result.raw)) {
    body.tools = [{ type: 'deepseek_web_search' }];
    result = await send();
  }
  if (result.status === 400 && (body.plugins || body.search_parameters || body.disable_search || body.web_search_options || body.tools)
    && !/max_tokens|max_completion_tokens/i.test(result.raw)
    && /plugin|search_parameters|disable_search|web_search|google_search|deepseek_web_search|deepseek_read_url|tools|unknown field|unrecognized|not supported/i.test(result.raw)) {
    // A retry may remove an optional tool, but must never remove an explicit opt-out.
    if (body.disable_search === true || body.search_parameters?.mode === 'off') {
      throw new Error('The provider rejected this request with web search disabled. No retry was sent without that restriction. '
        + providerError(result.status, result.raw, profile, endpoint, key).message);
    }
    delete body.plugins;
    delete body.search_parameters;
    delete body.web_search_options;
    delete body.tools;
    result = await send();
  }
  if (result.status === 400 && body.max_tokens && /max_completion_tokens|unsupported.{0,60}max_tokens/i.test(result.raw)) {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
    result = await send();
  }
  if (result.status === 400 && (body.max_tokens || body.max_completion_tokens)
    && (/max_tokens|max_completion_tokens/i.test(result.raw)
      || (!isInputTooLongError(result.raw) && /maximum context|exceed|too large|must be less|range/i.test(result.raw)))) {
    delete body.max_tokens;
    delete body.max_completion_tokens;
    result = await send();
  }
  if (result.response) return result.response;
  throw providerError(result.status, result.raw, profile, endpoint, key);
}

async function fetchProviderModels(profile, key, signal) {
  if (providerKeyRequired(profile) && !key) {
    throw new Error('Add an API key for ' + profile.label + ' in Settings → LLM.');
  }
  await ensureHostAccess(profile);
  const endpoint = modelsEndpoint(profile);
  if (!endpoint) throw new Error('Enter a valid base URL in Settings → LLM.');
  const headers = { Accept: 'application/json', ...providerHeaders(profile, key, 'models') };
  const started = Date.now();
  let response;
  try {
    response = await fetch(endpoint, { headers, signal, credentials: 'omit', redirect: 'error' });
  } catch (error) {
    if (signal.aborted && error?.name !== 'TimeoutError' && signal.reason?.name !== 'TimeoutError') {
      signal.throwIfAborted();
    }
    throw friendlyFetchError(error, endpoint, profile, key);
  }
  if (!response.ok) {
    const raw = await boundedResponse(response, 65536).text();
    throw providerError(response.status, raw, profile, endpoint, key);
  }
  const data = await boundedResponse(response).json();
  if (profile.provider === 'openrouter' && Array.isArray(data?.data)) {
    mergeOpenRouterPricing(data.data).catch(() => {});
  }
  const { models, modelMeta } = parseModelCatalog(profile.provider, data);
  return { models, modelMeta, endpoint, latency: Date.now() - started };
}

async function testChat(profile, key, signal) {
  if (!profile.model) throw new Error('Enter or select a model first.');
  await ensureHostAccess(profile);
  const endpoint = chatEndpoint(profile);
  if (!endpoint) throw new Error('Enter a valid base URL in Settings → LLM.');
  const body = {
    model: profile.model,
    messages: [{ role: 'user', content: 'Reply with OK.' }],
    stream: false,
    max_tokens: profile.provider === 'meta' ? 64 : 16,
  };
  if (profile.provider === 'meta') {
    body.reasoning_effort = 'minimal';
  }
  if (!profile.allowWebSearch) {
    if (profile.provider === 'perplexity') body.disable_search = true;
    if (profile.provider === 'xai') body.search_parameters = { mode: 'off' };
  }
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...providerHeaders(profile, key, 'chat'),
  };
  const send = async () => {
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal, credentials: 'omit', redirect: 'error',
      });
      if (response.ok) return { response };
      return { status: response.status, raw: await boundedResponse(response, 65536).text() };
    } catch (error) {
      if (signal.aborted && error?.name !== 'TimeoutError' && signal.reason?.name !== 'TimeoutError') {
        signal.throwIfAborted();
      }
      throw friendlyFetchError(error, endpoint, profile, key);
    }
  };
  let result = await send();
  if (result.status === 400 && body.reasoning_effort && /reasoning_effort/i.test(result.raw)) {
    delete body.reasoning_effort;
    result = await send();
  }
  if (result.status === 400 && body.max_tokens && /max_tokens|max_completion_tokens/i.test(result.raw)) {
    body.max_completion_tokens = body.max_tokens;
    delete body.max_tokens;
    result = await send();
  }
  if (!result.response) throw providerError(result.status, result.raw, profile, endpoint, key);
  const data = await boundedResponse(result.response).json();
  if (!Array.isArray(data?.choices) || !data.choices.length) throw new Error('The selected model did not return a chat response.');
  const reader = makeStreamReader();
  try { reader.apply(data); } catch {}
  return {
    model: reader.model || profile.model,
    finish: reader.finish || '',
    serviceTier: reader.serviceTier || '',
    usage: reader.usage,
    rawUsage: reader.rawUsage,
    rawTimings: reader.rawTimings,
    toolsInfo: reader.toolsInfo,
  };
}

async function requestProfile(message = {}) {
  const { config, keys } = await readState();
  const saved = message.profileId ? config.profiles.find((row) => row.id === message.profileId) : null;
  const source = message.profile && typeof message.profile === 'object' ? message.profile : saved;
  if (!source) throw new Error('Configure an LLM profile in Settings → LLM.');
  const profile = normalizeProfile(source);
  profile.endpoint = canonicalEndpoint(profile.endpoint);
  let key = validateKey(message.key);
  if (!key && saved && credentialScope(saved) === credentialScope(profile)) key = keyFor(keys, saved);
  return { profile, key, savedId: saved?.id || null };
}

export async function listLlmModels(message = {}) {
  const { profile, key } = await requestProfile(message);
  try {
    const result = await fetchProviderModels(profile, key, AbortSignal.timeout(15000));
    return {
      provider: profile.provider,
      endpoint: result.endpoint,
      models: result.models,
      modelMeta: result.modelMeta,
      latency: result.latency,
    };
  } catch (error) {
    throw scrubError(error, key);
  }
}

export async function getLlmModelInfo(message = {}) {
  const { profile, key } = await requestProfile(message);
  if (!profile.model) return { model: '', capabilities: resolveModelCapabilities(profile.provider, '') };
  let apiMeta = null;
  try {
    if (profile.provider === 'ollama') {
      await ensureHostAccess(profile);
      apiMeta = await showModel(profile.model, relayLoopback);
    } else if (profile.provider === 'gemini' && key) {
      await ensureHostAccess(profile);
      const id = profile.model.replace(/^models\//, '');
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(id);
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'x-goog-api-key': key },
        signal: AbortSignal.timeout(10000),
        credentials: 'omit',
        redirect: 'error',
      });
      if (res.ok) {
        const data = await boundedResponse(res, 256 * 1024).json();
        apiMeta = {
          contextLength: extractContextLength(data),
          maxOutputTokens: extractMaxOutputTokens(data),
          thinking: typeof data?.thinking === 'boolean'
            ? (data.thinking ? { supported: true, levels: ['default', 'off', 'low', 'medium', 'high'] } : { supported: false, levels: ['default'] })
            : null,
        };
      }
    } else if (profile.provider === 'llamacpp') {
      await ensureHostAccess(profile);
      const origin = providerOrigin(profile);
      const res = await fetch(origin + '/props', {
        headers: { Accept: 'application/json', ...providerHeaders(profile, key, 'models') },
        signal: AbortSignal.timeout(6000),
        credentials: 'omit',
        redirect: 'error',
      });
      if (res.ok) {
        const data = await boundedResponse(res, 256 * 1024).json();
        const nCtx = Math.floor(Number(data?.default_generation_settings?.n_ctx));
        if (Number.isFinite(nCtx) && nCtx >= 1024) apiMeta = { contextLength: nCtx, thinking: null };
      }
    } else if (profile.provider === 'lmstudio') {
      await ensureHostAccess(profile);
      const origin = providerOrigin(profile);
      const res = await fetch(origin + '/api/v0/models', {
        headers: { Accept: 'application/json', ...providerHeaders(profile, key, 'models') },
        signal: AbortSignal.timeout(6000),
        credentials: 'omit',
        redirect: 'error',
      });
      if (res.ok) {
        const data = await boundedResponse(res, 512 * 1024).json();
        const catalog = parseModelCatalog('lmstudio', data);
        if (catalog.modelMeta[profile.model]) apiMeta = catalog.modelMeta[profile.model];
      }
    }
  } catch {
    // Fall back to known/cached capabilities if optional detail endpoint is unavailable.
  }
  return {
    model: profile.model,
    capabilities: resolveModelCapabilities(profile.provider, profile.model, apiMeta),
  };
}

export async function testLlmConnection(message = {}) {
  const { profile, key, savedId } = await requestProfile(message);
  if (providerKeyRequired(profile) && !key) {
    throw new Error('Enter an API key for ' + profile.label + ' before testing.');
  }
  const started = Date.now();
  let models = [];
  let modelMeta = {};
  let modelError;
  let ranLocalTestChat = false;
  try {
    try {
      const listed = await fetchProviderModels(profile, key, AbortSignal.timeout(15000));
      models = listed.models;
      modelMeta = listed.modelMeta || {};
      if (profile.provider === 'ollama') {
        if (!profile.model) {
          if (!models.length) throw new Error('Ollama is reachable, but no models are installed.');
          return {
            ok: true, mode: 'models', provider: profile.provider, models, modelMeta,
            latency: listed.latency,
          };
        }
        if (!models.some((model) => model === profile.model || model === profile.model + ':latest')) {
          throw new Error('Ollama is reachable, but it does not list the selected model.');
        }
        return {
          ok: true, mode: 'models', provider: profile.provider, models, modelMeta,
          telemetryProbe: { kind: 'ollama', testedAt: Date.now() },
          latency: listed.latency,
        };
      }
    } catch (error) {
      modelError = error;
      if (profile.provider === 'ollama' || error.code === 'HOST_ACCESS' || [401, 403, 429].includes(error.status)
        || (error.status >= 500 && error.status < 600) || (!error.status && !/404|405/.test(error.message))) {
        throw error;
      }
    }
    if (!profile.model) {
      if (modelError) throw modelError;
      throw new Error('The provider returned no models. Enter a model ID and test again.');
    }
    const isLocalChat = providerSpecFor(profile).local && profile.provider !== 'ollama';
    const testTimeoutMs = isLocalChat ? 60000 : 15000;
    ranLocalTestChat = isLocalChat;
    const sampleResponse = await testChat(profile, key, AbortSignal.timeout(testTimeoutMs));
    return {
      ok: true, mode: 'chat', provider: profile.provider, models, modelMeta,
      telemetryProbe: { kind: 'chat', sampleResponse, testedAt: Date.now() },
      latency: Date.now() - started,
    };
  } catch (error) {
    throw scrubError(error, key);
  } finally {
    if (ranLocalTestChat && message.unloadAfterTest === true) {
      await unloadLocalServerModel({
        provider: profile.provider,
        endpoint: profile.endpoint,
        model: profile.model,
        profileId: savedId || '',
        key,
      }).catch(() => {});
    }
  }
}


function mergePlainObject(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
  const out = target ? { ...target } : {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      out[k] = mergePlainObject(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractUrlsFromText(text) {
  const urls = new Set();
  if (typeof text !== 'string' || !text) return urls;
  for (const match of text.matchAll(/https?:\/\/[^\s<>()[\]"']+/gi)) {
    const cleaned = match[0].replace(/[.,;:!?]+$/, '');
    try { urls.add(new URL(cleaned).href); } catch {}
  }
  return urls;
}

function extractInlineExternalSources(text, { includeBareUrls = false, ignoreUrls = null } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const extracted = [];
  const seen = new Set();
  const push = (rawUrl, rawTitle = '') => {
    const cleaned = String(rawUrl || '').trim().replace(/[.,;:!?]+$/, '');
    try {
      const u = new URL(cleaned);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
      if (/(?:^|\.)(?:youtube\.com|youtu\.be)$/i.test(u.hostname)) return;
      if (ignoreUrls?.has(u.href) || seen.has(u.href)) return;
      seen.add(u.href);
      extracted.push({ url: u.href, title: String(rawTitle || '').trim() });
    } catch {}
  };
  for (const match of text.matchAll(/\[([^\]\r\n]{1,120})\]\((https?:\/\/[^\s<>()]+)\)/gi)) {
    push(match[2], match[1]);
  }
  if (includeBareUrls) {
    for (const match of text.matchAll(/(?<![(\["'])(https?:\/\/[^\s<>()[\]"']+)/gi)) {
      push(match[1], '');
    }
  }
  return extracted;
}

function makeStreamReader(options = {}) {
  const allowWebSearch = options?.allowWebSearch === true;
  const promptUrls = options?.promptUrls instanceof Set ? options.promptUrls : null;
  let content = '';
  let thinkingText = '';
  let thought = false;
  let usage = null;
  let rawUsage = null;
  let rawTimings = null;
  let model = '';
  let serviceTier = '';
  let finish = '';
  let done = false;
  const toolQueries = [];
  const toolSources = [];
  const toolNames = [];
  let webSearchUsed = false;

  function pushSource(rawUrl, rawTitle = '') {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!url || !/^https?:\/\//i.test(url)) return;
    toolSources.push({ url, title: typeof rawTitle === 'string' ? rawTitle.trim() : '' });
    webSearchUsed = true;
  }

  function collectQueriesFromArgs(raw) {
    if (!raw) return;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return; }
    }
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.query === 'string' && raw.query.trim()) toolQueries.push(raw.query.trim());
    if (typeof raw.q === 'string' && raw.q.trim()) toolQueries.push(raw.q.trim());
    if (Array.isArray(raw.queries)) {
      for (const q of raw.queries) if (typeof q === 'string' && q.trim()) toolQueries.push(q.trim());
    }
    if (typeof raw.url === 'string') pushSource(raw.url, raw.title || '');
  }

  function collectToolsFrom(data, choice, delta) {
    for (const citeList of [
      data?.citations, choice?.message?.citations, delta?.citations,
      data?.citations_delta, delta?.citations_delta,
    ]) {
      const items = Array.isArray(citeList) ? citeList : (citeList && typeof citeList === 'object' ? [citeList] : null);
      if (!items) continue;
      for (const c of items) {
        if (typeof c === 'string') pushSource(c);
        else if (c && typeof c === 'object') {
          const inner = c.citation || c.url_citation || c;
          pushSource(inner.url || inner.uri || inner.link, inner.title || inner.site_name || '');
        }
      }
      if (items.length) { webSearchUsed = true; toolNames.push('web_search'); }
    }
    for (const resList of [data?.search_results, choice?.message?.search_results, delta?.search_results]) {
      if (!Array.isArray(resList)) continue;
      for (const s of resList) {
        if (s && typeof s === 'object') pushSource(s.url || s.link || s.uri, s.title || s.site_name || '');
      }
      if (resList.length) { webSearchUsed = true; toolNames.push('web_search'); }
    }
    if (Array.isArray(data?.web_search)) {
      for (const s of data.web_search) {
        if (s && typeof s === 'object') pushSource(s.link || s.url || s.uri, s.title || s.site_name || '');
      }
      if (data.web_search.length) { webSearchUsed = true; toolNames.push('web_search'); }
    }
    for (const gm of [
      data?.groundingMetadata, data?.grounding_metadata,
      choice?.groundingMetadata, choice?.grounding_metadata,
      choice?.message?.groundingMetadata, choice?.message?.grounding_metadata,
      delta?.groundingMetadata, delta?.grounding_metadata,
    ]) {
      if (!gm || typeof gm !== 'object') continue;
      if (Array.isArray(gm.webSearchQueries)) {
        for (const q of gm.webSearchQueries) if (typeof q === 'string' && q.trim()) toolQueries.push(q.trim());
      }
      if (Array.isArray(gm.web_search_queries)) {
        for (const q of gm.web_search_queries) if (typeof q === 'string' && q.trim()) toolQueries.push(q.trim());
      }
      const chunks = gm.groundingChunks || gm.grounding_chunks;
      if (Array.isArray(chunks)) {
        for (const ch of chunks) {
          const web = ch?.web || ch?.retrievedContext || ch?.retrieved_context || ch?.maps || ch;
          pushSource(web?.uri || web?.url, web?.title || '');
        }
      }
      const hasGroundingSignals = !!(
        toolQueries.length
        || toolSources.length
        || gm.searchEntryPoint
        || gm.search_entry_point
        || (Array.isArray(gm.groundingSupports) && gm.groundingSupports.length)
        || (Array.isArray(gm.grounding_supports) && gm.grounding_supports.length)
      );
      if (hasGroundingSignals) { webSearchUsed = true; toolNames.push('google_search'); }
    }
    for (const ucm of [
      data?.urlContextMetadata, data?.url_context_metadata,
      choice?.urlContextMetadata, choice?.url_context_metadata,
    ]) {
      const list = ucm?.urlMetadata || ucm?.url_metadata;
      if (!Array.isArray(list)) continue;
      for (const item of list) pushSource(item?.retrievedUrl || item?.retrieved_url || item?.url, item?.title || '');
    }
    for (const srcList of [data?.sources, choice?.message?.sources, delta?.sources]) {
      if (!Array.isArray(srcList)) continue;
      for (const s of srcList) {
        if (typeof s === 'string') pushSource(s);
        else if (s && typeof s === 'object') pushSource(s.url || s.uri || s.link, s.title || s.site_name || '');
      }
      if (srcList.length) toolNames.push('deepseek_web_search');
    }
    for (const annList of [delta?.annotations, choice?.message?.annotations, data?.annotations]) {
      if (!Array.isArray(annList)) continue;
      for (const ann of annList) {
        const cite = ann?.url_citation || ann;
        if (cite?.url || cite?.uri) {
          pushSource(cite.url || cite.uri, cite.title || cite.site_name || '');
          toolNames.push('web_search');
        }
      }
    }
    for (const srvCalls of [data?.server_tool_calls, choice?.message?.server_tool_calls, delta?.server_tool_calls]) {
      if (!Array.isArray(srvCalls)) continue;
      for (const call of srvCalls) {
        if (!call || typeof call !== 'object') continue;
        const name = call.name || call.type || call.action || call.kind;
        if (typeof name === 'string' && name.trim()) {
          toolNames.push(name.trim());
          if (/search|web|fetch|read_url|browse/i.test(name)) webSearchUsed = true;
        }
        collectQueriesFromArgs(call);
        collectQueriesFromArgs(call.input || call.arguments || call.function?.arguments);
        for (const arr of [call.results, call.sources, call.pages, call.search_results, call.search_results?.results]) {
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            if (typeof item === 'string') pushSource(item);
            else if (item && typeof item === 'object') pushSource(item.url || item.uri || item.link, item.title || item.site_name || '');
          }
        }
      }
    }
    for (const calls of [delta?.tool_calls, choice?.message?.tool_calls]) {
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        const name = call?.function?.name || call?.name || call?.type;
        if (typeof name === 'string' && name.trim()) {
          toolNames.push(name.trim());
          if (/search|web|fetch|read_url|browse/i.test(name)) webSearchUsed = true;
        }
        collectQueriesFromArgs(call?.function?.arguments || call?.arguments);
      }
    }
    for (const execList of [delta?.executed_tools, choice?.message?.executed_tools, data?.executed_tools]) {
      if (!Array.isArray(execList)) continue;
      for (const tool of execList) {
        const name = tool?.type || tool?.name;
        if (typeof name === 'string' && name.trim()) {
          toolNames.push(name.trim());
          if (/search|web|fetch|read_url|browse/i.test(name)) webSearchUsed = true;
        }
        collectQueriesFromArgs(tool?.arguments);
        if (Array.isArray(tool?.search_results?.results)) {
          for (const r of tool.search_results.results) {
            if (r?.url) pushSource(r.url, r.title || '');
          }
        }
      }
    }
  }

  function apply(data) {
    if (!data || typeof data !== 'object') return;
    if (data.error) {
      const error = data.error;
      throw new Error(typeof error === 'string' ? error : (error.message || 'The provider returned an error.'));
    }
    if (typeof data.model === 'string' && data.model.trim()) model = data.model.trim();
    else if (typeof data.modelVersion === 'string' && data.modelVersion.trim()) model = data.modelVersion.trim();
    if (typeof data.service_tier === 'string' && data.service_tier.trim()) serviceTier = data.service_tier.trim();
    if (data.usage && typeof data.usage === 'object') {
      usage = usageFor(data.usage) || usage;
      rawUsage = mergePlainObject(rawUsage, data.usage);
      const stu = data.usage.server_tool_use;
      if (stu && typeof stu === 'object') {
        if (Number(stu.tool_search) > 0) { webSearchUsed = true; toolNames.push('deepseek_web_search'); }
        if (Number(stu.tool_fetch) > 0) { webSearchUsed = true; toolNames.push('deepseek_read_url'); }
        if (Number(stu.tool_image_search) > 0) { webSearchUsed = true; toolNames.push('deepseek_image_search'); }
      }
    }
    if (data.usageMetadata && typeof data.usageMetadata === 'object') {
      const um = data.usageMetadata;
      const promptTok = Math.floor(Number(um.promptTokenCount) || 0);
      const candTok = Math.floor(Number(um.candidatesTokenCount) || 0);
      const thoughtTok = Math.floor(Number(um.thoughtsTokenCount) || 0);
      const cachedTok = Math.floor(Number(um.cachedContentTokenCount) || 0);
      const outTok = candTok + thoughtTok;
      const totalTok = Math.floor(Number(um.totalTokenCount) || 0) || (promptTok + outTok);
      const toolPromptTok = Math.floor(Number(um.toolUsePromptTokenCount) || 0);
      const mappedUsage = {
        prompt_tokens: promptTok,
        completion_tokens: outTok,
        ...(um.candidatesTokenCount !== undefined ? { response_tokens: candTok } : {}),
        total_tokens: totalTok,
        ...(cachedTok > 0 ? { prompt_tokens_details: { cached_tokens: cachedTok } } : {}),
        ...(thoughtTok > 0 ? { completion_tokens_details: { reasoning_tokens: thoughtTok } } : {}),
        ...(toolPromptTok > 0 ? { tool_use_prompt_tokens: toolPromptTok } : {}),
      };
      if (toolPromptTok > 0) {
        webSearchUsed = true;
        toolNames.push('google_search');
      }
      usage = usageFor(mappedUsage) || usage;
      rawUsage = mergePlainObject(rawUsage, mappedUsage);
    }
    if (data.x_groq?.usage && typeof data.x_groq.usage === 'object') {
      usage = usageFor(data.x_groq.usage) || usage;
      rawUsage = mergePlainObject(rawUsage, data.x_groq.usage);
    }
    if (data.timings && typeof data.timings === 'object') {
      rawTimings = mergePlainObject(rawTimings, data.timings);
    }
    if (data.stats && typeof data.stats === 'object') {
      rawTimings = mergePlainObject(rawTimings, data.stats);
    }
    const choice = Array.isArray(data.choices) ? data.choices[0] : null;
    const delta = choice ? (choice.delta || choice.message || {}) : null;
    collectToolsFrom(data, choice, delta);
    if (choice) {
      const next = extractText(delta.content ?? choice.text);
      const reasoning = extractText(delta.reasoning_content) || extractText(delta.reasoning) || extractText(delta.thinking);
      if (next) {
        content += next;
        if (content.length > 1048576) throw new Error('The provider answer exceeded the display limit.');
      }
      if (reasoning) {
        thought = true;
        if (thinkingText.length < 524288) thinkingText += reasoning;
      }
      if (choice.finish_reason) finish = String(choice.finish_reason);
    }
    const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
    if (candidate) {
      collectToolsFrom(data, candidate, null);
      const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const text = typeof part.text === 'string' ? part.text : '';
        if (!text) continue;
        if (part.thought === true) {
          thought = true;
          if (thinkingText.length < 524288) thinkingText += text;
        } else {
          content += text;
          if (content.length > 1048576) throw new Error('The provider answer exceeded the display limit.');
        }
      }
      if (candidate.finishReason) {
        const rawReason = String(candidate.finishReason).trim().toUpperCase();
        finish = rawReason === 'MAX_TOKENS' ? 'length' : rawReason.toLowerCase();
      }
    }
    if (typeof data.type === 'string' && data.type.startsWith('response.')) {
      const ingestResponseItem = (item) => {
        if (!item || typeof item !== 'object') return;
        if (item.type === 'web_search_call') {
          webSearchUsed = true;
          toolNames.push('web_search');
          collectQueriesFromArgs(item.action || item);
          if (Array.isArray(item.action?.sources)) {
            for (const s of item.action.sources) {
              if (typeof s === 'string') pushSource(s);
              else if (s && typeof s === 'object') pushSource(s.url || s.uri, s.title || s.site_name || '');
            }
          }
        } else if (item.type === 'message' && Array.isArray(item.content)) {
          for (const block of item.content) {
            if (!Array.isArray(block?.annotations)) continue;
            for (const ann of block.annotations) {
              const cite = ann?.url_citation || ann;
              if (cite?.url || cite?.uri) {
                pushSource(cite.url || cite.uri, cite.title || cite.site_name || '');
                webSearchUsed = true;
                toolNames.push('web_search');
              }
            }
          }
        }
      };
      if (data.type === 'response.failed') {
        const err = data.response?.error;
        throw new Error(typeof err === 'string' ? err : (err?.message || 'The provider returned an error.'));
      }
      if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
        content += data.delta;
        if (content.length > 1048576) throw new Error('The provider answer exceeded the display limit.');
      } else if ((data.type === 'response.reasoning_summary_text.delta' || data.type === 'response.reasoning_text.delta')
        && typeof data.delta === 'string') {
        thought = true;
        if (thinkingText.length < 524288) thinkingText += data.delta;
      } else if (data.type.startsWith('response.web_search_call.')) {
        webSearchUsed = true;
        toolNames.push('web_search');
      } else if (data.type === 'response.output_text.annotation.added' && data.annotation) {
        const cite = data.annotation.url_citation || data.annotation;
        if (cite?.url || cite?.uri) {
          pushSource(cite.url || cite.uri, cite.title || cite.site_name || '');
          webSearchUsed = true;
          toolNames.push('web_search');
        }
      } else if (data.type === 'response.output_item.done' && data.item) {
        ingestResponseItem(data.item);
      } else if (data.type === 'response.completed' || data.type === 'response.incomplete') {
        done = true;
        finish = data.type === 'response.incomplete' ? 'length' : 'stop';
        const resp = data.response;
        if (resp && typeof resp === 'object') {
          if (typeof resp.model === 'string' && resp.model.trim()) model = resp.model.trim();
          if (typeof resp.service_tier === 'string' && resp.service_tier.trim()) serviceTier = resp.service_tier.trim();
          if (Array.isArray(resp.output)) {
            for (const item of resp.output) ingestResponseItem(item);
          }
          if (resp.usage && typeof resp.usage === 'object') {
            const u = resp.usage;
            const inTok = Math.floor(Number(u.input_tokens) || 0);
            const outTok = Math.floor(Number(u.output_tokens) || 0);
            const totalTok = Math.floor(Number(u.total_tokens) || 0) || (inTok + outTok);
            const cachedTok = Math.floor(Number(u.input_tokens_details?.cached_tokens) || 0);
            const reasonTok = Math.floor(Number(u.output_tokens_details?.reasoning_tokens) || 0);
            const mapped = {
              prompt_tokens: inTok,
              completion_tokens: outTok,
              total_tokens: totalTok,
              ...(cachedTok > 0 ? { prompt_tokens_details: { cached_tokens: cachedTok } } : {}),
              ...(reasonTok > 0 ? { completion_tokens_details: { reasoning_tokens: reasonTok } } : {}),
            };
            usage = usageFor(mapped) || usage;
            rawUsage = mergePlainObject(rawUsage, mapped);
          }
        }
      }
    }
    if (data.done === true) done = true;
  }
  function parseLine(raw) {
    const line = String(raw || '').trim();
    if (!line || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:')) return;
    const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    if (!payload || (payload[0] !== '{' && payload[0] !== '[')) return;
    let data;
    try { data = JSON.parse(payload); } catch { return; }
    apply(data);
  }
  return {
    apply,
    parseLine,
    get content() { return content; },
    get thinking() { return thought; },
    get thinkingText() { return thinkingText; },
    get usage() { return usage; },
    get rawUsage() { return rawUsage; },
    get rawTimings() { return rawTimings; },
    get model() { return model; },
    get serviceTier() { return serviceTier; },
    get toolsInfo() {
      let used = webSearchUsed;
      let sources = toolSources;
      let tools = toolNames;
      if (used && !sources.length && content) {
        // Fallback when search metadata/tokens confirm search ran, without returning source chunks.
        const extracted = extractInlineExternalSources(content, { includeBareUrls: true });
        if (extracted.length) sources = extracted;
      } else if (!used && allowWebSearch && !sources.length && content) {
        // Fallback when a model with web search enabled drops both groundingMetadata and tool token counts
        // (e.g. Gemini 3.x streams) yet cites new external Markdown links not present in the prompt.
        const extracted = extractInlineExternalSources(content, { includeBareUrls: false, ignoreUrls: promptUrls });
        if (extracted.length) {
          sources = extracted;
          used = true;
          tools = [...toolNames, 'web_search'];
        }
      }
      return { webSearchUsed: used, queries: toolQueries, sources, tools };
    },
    get finish() { return finish; },
    get done() { return done; },
  };
}

async function readStream(response, signal, onUpdate, readerOptions = {}) {
  const reader = makeStreamReader(readerOptions);
  const contentType = response.headers.get('content-type') || '';
  response = boundedResponse(response);
  if (/application\/json/i.test(contentType) && !/event-stream/i.test(contentType)) {
    const raw = await response.text();
    let whole = null;
    try { whole = JSON.parse(raw); } catch {}
    if (whole) {
      if (Array.isArray(whole)) {
        for (const item of whole) reader.apply(item);
        reader.apply({ done: true });
      } else {
        reader.apply(whole);
        if ((Array.isArray(whole.choices) && whole.choices[0]?.message) || Array.isArray(whole.candidates)) {
          reader.apply({ done: true });
        }
      }
    }
    else for (const line of raw.split(/\r?\n/)) reader.parseLine(line);
    onUpdate(reader);
  } else {
    const body = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      while (!reader.done) {
        signal.throwIfAborted();
        const { value, done } = await body.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        if (buffer.length > 512 * 1024) throw new Error('The provider returned an oversized stream event.');
        for (const line of lines) {
          reader.parseLine(line);
          if (reader.done) break;
        }
        onUpdate(reader);
      }
      if (!reader.done && buffer.trim()) {
        reader.parseLine(buffer);
        onUpdate(reader);
      }
    } finally {
      await body.cancel().catch(() => {});
      body.releaseLock();
    }
  }
  return reader;
}

export async function performLlmChat({ profile, key, messages, thinking, allowWebSearch, maxOutputTokens, contextWindow }, send) {
  const signal = AbortSignal.timeout(15 * 60000);
  const startedAt = performance.now();
  let firstTokenAt = 0;
  let firstContentAt = 0;
  try {
    const effectiveAllowWebSearch = typeof allowWebSearch === 'boolean' ? allowWebSearch : !!profile?.allowWebSearch;
    let promptUrls = null;
    if (effectiveAllowWebSearch) {
      promptUrls = new Set();
      for (const msg of messages || []) {
        for (const u of extractUrlsFromText(msg?.content)) promptUrls.add(u);
      }
    }
    const requestMeta = {};
    const response = await requestChat(profile, key, messages, thinking, signal, {
      allowWebSearch: effectiveAllowWebSearch, maxOutputTokens, contextWindow, requestMeta,
    });
    const streamAllowWebSearch = effectiveAllowWebSearch && !requestMeta.webSearchDisabled;
    let last = 0;
    const reader = await readStream(response, signal, (state) => {
      if (!firstTokenAt && (state.content || state.thinking)) firstTokenAt = performance.now();
      if (!firstContentAt && state.content) firstContentAt = performance.now();
      if ((!state.content && !state.thinking) || Date.now() - last < 100) return;
      last = Date.now();
      send({
        type: 'update',
        content: state.content,
        thinking: state.thinking,
        thinkingText: state.thinkingText,
        usage: state.usage,
      });
    }, { allowWebSearch: streamAllowWebSearch, promptUrls });
    signal.throwIfAborted();
    if (!reader.done && !reader.finish) throw new Error('The provider stream ended before the model finished. Try again.');
    if (!reader.content.trim() && !reader.thinking) {
      throw new Error('The model returned no answer text. Check the model name and try again.');
    }
    const finishedAt = performance.now();
    const clientTimings = {
      promptSec: firstTokenAt > startedAt ? (firstTokenAt - startedAt) / 1000 : 0,
      generationSec: firstTokenAt > 0 && finishedAt > firstTokenAt ? (finishedAt - firstTokenAt) / 1000 : 0,
      contentSec: firstContentAt > 0 && finishedAt > firstContentAt ? (finishedAt - firstContentAt) / 1000 : 0,
      totalSec: finishedAt > startedAt ? (finishedAt - startedAt) / 1000 : 0,
    };
    send({
      type: 'done',
      content: reader.content,
      thinking: reader.thinking,
      thinkingText: reader.thinkingText,
      usage: reader.usage,
      rawUsage: reader.rawUsage,
      rawTimings: reader.rawTimings,
      clientTimings,
      model: reader.model,
      serviceTier: reader.serviceTier,
      toolsInfo: reader.toolsInfo,
      ...(requestMeta.fallbackNote ? { fallbackNote: requestMeta.fallbackNote } : {}),
      finish: reader.finish,
    });
  } catch (error) {
    throw scrubError(error, key);
  }
}

// Both trusted entry points resolve credentials here, after checking the saved destination.
async function beginProviderChat(message, send, connected) {
  const { profile, key } = await chatProfile(message.profileId, message.destination);
  if (profile.provider === 'ollama') throw new Error('Ollama uses the local model connection, not the remote API.');
  if (!Array.isArray(message.messages) || !message.messages.length || message.messages.length > 200
    || message.messages.some((item) => !['system', 'user', 'assistant'].includes(item?.role) || typeof item.content !== 'string')
    || new Blob([JSON.stringify(message.messages)]).size > 4 * 1024 * 1024) {
    throw new Error('The prompt is invalid or exceeds the size limit.');
  }
  if (providerKeyRequired(profile) && !key) {
    throw new Error('Add an API key for ' + profile.label + ' in Settings → LLM.');
  }
  await ensureHostAccess(profile);
  if (!connected()) return;
  return relayOffscreen('provider-chat', {
    profile, key, messages: message.messages, thinking: message.thinking,
    allowWebSearch: profile.allowWebSearch === true,
    maxOutputTokens: Number(message.maxOutputTokens) || profile.maxOutputTokens || 0,
    contextWindow: Number(message.contextWindow) || 0,
  }, send);
}

export async function streamBackgroundChat(message, signal, onUpdate) {
  signal.throwIfAborted();
  const result = Promise.withResolvers();
  const cancel = await beginProviderChat(message, event => {
    if (event.type === 'update') onUpdate(event);
    if (event.type === 'done') result.resolve(event);
    if (event.type === 'error') result.reject(new Error(event.error));
  }, () => !signal.aborted);
  const abort = () => result.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    return await result.promise;
  } finally {
    signal.removeEventListener('abort', abort);
    cancel?.();
  }
}

export function connectLlmChat(port) {
  let started = false;
  let connected = true;
  let cancel;
  const send = (message) => {
    if (!connected) return;
    try { port.postMessage(message); } catch {}
  };
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    connected = false;
    cancel?.();
  });
  port.onMessage.addListener((message) => {
    if (started || message?.type !== 'start') return;
    started = true;
    (async () => {
      cancel = await beginProviderChat(message, send, () => connected);
      if (!connected) cancel?.();
    })().catch((error) => {
      send({ type: 'error', error: error.message || String(error), code: error.code });
    });
  });
}
